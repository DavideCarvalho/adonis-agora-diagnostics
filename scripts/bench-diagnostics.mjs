#!/usr/bin/env node
/**
 * Diagnostics hot-path bench: in-memory emit / trace / listener dispatch / recent-events buffer,
 * and the Redis relay against a real Redis (publish / message counts via INFO commandstats and a
 * counting subscriber wrapper).
 *
 *   node scripts/bench-diagnostics.mjs --one-round
 *   DIAG_BENCH_REDIS_URL=redis://127.0.0.1:32960 \
 *     node scripts/bench-diagnostics.mjs --compare <baseRoot> <branchRoot> --rounds 5
 *
 * Scenarios:
 *   emit-unsubscribed       — emit() with no subscriber (fast path)
 *   emit-subscribed-plain   — emit() with a subscriber and no options
 *   emit-subscribed-opts    — emit() with a subscriber, durationMs and app
 *   listeners-for           — cached listenersFor(lib, event) lookup
 *   listener-unrelated      — exact-event listener dispatch: emit an unrelated event of the same lib
 *   listener-exact          — exact-event listener dispatch: emit the listened event
 *   trace-no-subscriber     — trace() with no span subscriber
 *   trace-start-only        — trace() with only the :start sub-channel subscribed (performance.now calls)
 *   recent-object           — RecentEventsBuffer.push of a small object payload (JSON/byteLength calls)
 *   recent-string           — RecentEventsBuffer.push of a short string payload (JSON/byteLength calls)
 *   redis-forward-secret    — Redis relay forwarding a turn of N events (secret auth)
 *   redis-forward-appkey    — Redis relay forwarding a turn of N events (appKey auth)
 *
 * Deterministic counts (subscription flags, performance.now calls, JSON.stringify / Buffer.byteLength
 * calls, Redis PUBLISH commands and wire messages) are the primary evidence; wall clock / CPU is
 * the median of interleaved rounds.
 */
import { execFileSync } from 'node:child_process';
import diagnostics_channel from 'node:diagnostics_channel';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(scriptPath, '..', '..');
const args = process.argv.slice(2);
const jsonOut = args.includes('--json');

function argValue(name, fallback) {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
}

function parseCounts(value, fallback = 1) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const ROUNDS = parseCounts(argValue('--rounds', '5'), 5);
const EMIT_OPS = parseCounts(argValue('--emit-ops', '500000'), 500000);
const LOOKUP_OPS = parseCounts(argValue('--lookup-ops', '500000'), 500000);
const LISTENER_OPS = parseCounts(argValue('--listener-ops', '100000'), 100000);
const TRACE_OPS = parseCounts(argValue('--trace-ops', '500000'), 500000);
const RECENT_OPS = parseCounts(argValue('--recent-ops', '20000'), 20000);
const REDIS_EVENTS = parseCounts(argValue('--redis-events', '100'), 100);
const REDIS_URL = process.env.DIAG_BENCH_REDIS_URL;
const RELAY_CHANNEL = 'agora:diagnostics:relay';

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
const round = (value, digits = 3) => Number(value.toFixed(digits));

async function importFrom(root, relativePath) {
  return import(pathToFileURL(join(root, relativePath)).href);
}

function warm(run, ops) {
  run(ops);
}

async function timed(run, ops) {
  const cpuStart = process.cpuUsage();
  const start = process.hrtime.bigint();
  await run();
  const wallUs = Number(process.hrtime.bigint() - start) / 1000;
  const cpu = process.cpuUsage(cpuStart);
  return {
    usPerOp: round(wallUs / ops, 3),
    cpuUsPerOp: round((cpu.user + cpu.system) / ops, 3),
  };
}

function patchCounter(object, key) {
  const original = object[key];
  let calls = 0;
  object[key] = function counted(...callArgs) {
    calls += 1;
    return original.apply(this, callArgs);
  };
  return {
    get: () => calls,
    reset: () => {
      calls = 0;
    },
    restore: () => {
      object[key] = original;
    },
  };
}

function parseCommandStats(text) {
  const stats = {};
  for (const line of String(text).split('\n')) {
    const match = /^cmdstat_([^:]+):calls=(\d+)/.exec(line.trim());
    if (match) stats[match[1]] = Number(match[2]);
  }
  return stats;
}

async function loadIoredis(root) {
  const candidates = [
    () => createRequire(join(root, 'packages/core/package.json')).resolve('ioredis'),
    () => createRequire('/tmp/perf-deps/package.json').resolve('ioredis'),
  ];
  for (const candidate of candidates) {
    try {
      const loaded = await import(pathToFileURL(candidate()).href);
      return loaded.default ?? loaded;
    } catch {
      // try the next location
    }
  }
  throw new Error('ioredis not found (install it in /tmp/perf-deps or the package)');
}

function instrumentPub(client) {
  const counts = { publishCalls: 0, pipelinePublishes: 0, pipelineExecs: 0 };
  const pub = {
    publish(channel, message) {
      counts.publishCalls += 1;
      return client.publish(channel, message);
    },
    pipeline() {
      const pipeline = client.pipeline();
      const originalPublish = pipeline.publish.bind(pipeline);
      const wrapped = {
        publish(channel, message) {
          counts.pipelinePublishes += 1;
          originalPublish(channel, message);
          return wrapped;
        },
        exec() {
          counts.pipelineExecs += 1;
          return pipeline.exec();
        },
      };
      return wrapped;
    },
    subscribe(channel, callback) {
      return callback === undefined
        ? client.subscribe(channel)
        : client.subscribe(channel, callback);
    },
    on(event, listener) {
      client.on(event, listener);
      return pub;
    },
    removeListener(event, listener) {
      client.removeListener(event, listener);
      return pub;
    },
    unsubscribe(channel) {
      return client.unsubscribe(channel);
    },
  };
  return { pub, counts };
}

function instrumentSub(client) {
  let messages = 0;
  const wrappers = new Map();
  const sub = {
    subscribe(channel, callback) {
      return callback === undefined
        ? client.subscribe(channel)
        : client.subscribe(channel, callback);
    },
    on(event, listener) {
      if (event === 'message') {
        const wrapped = (channel, message) => {
          messages += 1;
          listener(channel, message);
        };
        wrappers.set(listener, wrapped);
        client.on('message', wrapped);
      } else {
        client.on(event, listener);
      }
      return sub;
    },
    removeListener(event, listener) {
      if (event === 'message') {
        const wrapped = wrappers.get(listener);
        if (wrapped) {
          client.removeListener('message', wrapped);
          wrappers.delete(listener);
        }
      } else {
        client.removeListener(event, listener);
      }
      return sub;
    },
    unsubscribe(channel) {
      return client.unsubscribe(channel);
    },
  };
  return { sub, getMessages: () => messages };
}

const noopPub = {
  publish: () => 0,
  subscribe: () => undefined,
  on: () => noopPub,
  removeListener: () => noopPub,
  unsubscribe: () => undefined,
};

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for relayed events');
    await new Promise((resolveTick) => setImmediate(resolveTick));
  }
}

async function runRedisScenario(root, options) {
  const { lib, auth, events, createRelay, getChannel, isRelayed } = options;
  const Redis = await loadIoredis(root);
  const pubClient = new Redis(REDIS_URL);
  const subClient = new Redis(REDIS_URL);
  const admin = new Redis(REDIS_URL);
  const waitReady = (client) =>
    new Promise((resolveReady, rejectReady) => {
      if (client.status === 'ready') return resolveReady();
      client.once('ready', resolveReady);
      client.once('error', rejectReady);
    });
  await Promise.all([waitReady(pubClient), waitReady(subClient), waitReady(admin)]);

  const before = parseCommandStats(await admin.info('commandstats'));
  const sender = instrumentPub(pubClient);
  const receiverSub = instrumentSub(subClient);
  const errors = [];
  const onError = (error) => errors.push(error);

  const channel = getChannel(lib, 'evt');
  let remoteReceived = 0;
  const counter = (msg) => {
    if (isRelayed(msg)) remoteReceived += 1;
  };
  channel.subscribe(counter);

  const stopSender = createRelay({
    pub: sender.pub,
    receive: false,
    nodeId: 'bench-sender',
    libs: [lib],
    onError,
    ...auth,
  });
  const stopReceiver = createRelay({
    pub: noopPub,
    sub: receiverSub.sub,
    nodeId: 'bench-receiver',
    onError,
    ...auth,
  });
  const subscribeDeadline = Date.now() + 3000;
  for (;;) {
    const numsub = await admin.pubsub('numsub', RELAY_CHANNEL);
    if (Number(numsub?.[1] ?? 0) > 0) break;
    if (Date.now() > subscribeDeadline) throw new Error('receiver did not subscribe');
    await new Promise((resolveWait) => setTimeout(resolveWait, 1));
  }

  const batches = options.batches;
  const batchWalls = [];
  const cpuStart = process.cpuUsage();
  for (let batch = 0; batch < batches; batch += 1) {
    const target = (batch + 1) * events;
    const start = process.hrtime.bigint();
    for (let i = 0; i < events; i += 1) {
      options.emit(lib, 'evt', { i, ok: true });
    }
    await waitFor(() => remoteReceived >= target);
    batchWalls.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  const cpu = process.cpuUsage(cpuStart);
  const after = parseCommandStats(await admin.info('commandstats'));

  stopReceiver();
  stopSender();
  channel.unsubscribe(counter);
  await Promise.allSettled([pubClient.quit(), subClient.quit(), admin.quit()]);

  const publishDelta = ((after.publish ?? 0) - (before.publish ?? 0)) / batches;
  const senderPublishes = (sender.counts.publishCalls + sender.counts.pipelinePublishes) / batches;
  return {
    publishCommands: round(publishDelta, 3),
    wireMessages: round(receiverSub.getMessages() / batches, 3),
    receivedEvents: round(remoteReceived / batches, 3),
    msPerBatch: round(median(batchWalls), 3),
    cpuUsPerEvent: round((cpu.user + cpu.system) / (events * batches), 3),
    senderPublishCalls: round(senderPublishes, 3),
    errors: errors.length,
  };
}

async function runRound(root) {
  const channelMod = await importFrom(root, 'packages/core/dist/src/channel.js');
  const traceMod = await importFrom(root, 'packages/core/dist/src/trace.js');
  const listenersMod = await importFrom(root, 'packages/core/dist/src/listeners.js');
  const dispatchMod = await importFrom(root, 'packages/core/dist/src/listener_dispatch.js');
  const recentMod = await importFrom(root, 'packages/core/dist/src/recent.js');
  const registryMod = await importFrom(root, 'packages/core/dist/src/registry.js');
  const relayedMod = await importFrom(root, 'packages/core/dist/src/relayed.js');
  const relayMod = await importFrom(root, 'packages/core/dist/src/transports/redis.js');
  const { emit, getChannel } = channelMod;
  const { trace, traceChannelNames } = traceMod;
  const { resetRegistry } = registryMod;

  const scenarios = {};
  const payload = { userId: 'u1', ok: true };

  // emit-unsubscribed
  {
    const lib = 'bench-emit-unsub';
    const channel = getChannel(lib, 'evt');
    const unsubscribed = channel.hasSubscribers ? 0 : 1;
    warm(
      (n) => {
        for (let i = 0; i < n; i += 1) emit(lib, 'evt', payload);
      },
      Math.min(EMIT_OPS, 50000),
    );
    const timing = await timed(() => {
      for (let i = 0; i < EMIT_OPS; i += 1) emit(lib, 'evt', payload);
    }, EMIT_OPS);
    scenarios['emit-unsubscribed'] = { unsubscribed, ...timing };
  }

  // emit-subscribed-plain / emit-subscribed-opts
  {
    const lib = 'bench-emit-sub';
    let plainCount = 0;
    let optsCount = 0;
    const plainListener = () => {
      plainCount += 1;
    };
    const optsListener = () => {
      optsCount += 1;
    };
    const plainChannel = getChannel(lib, 'plain');
    const optsChannel = getChannel(lib, 'opts');
    plainChannel.subscribe(plainListener);
    optsChannel.subscribe(optsListener);
    warm(
      (n) => {
        for (let i = 0; i < n; i += 1) emit(lib, 'plain', payload);
      },
      Math.min(EMIT_OPS, 50000),
    );
    const plainTiming = await timed(() => {
      for (let i = 0; i < EMIT_OPS; i += 1) emit(lib, 'plain', payload);
    }, EMIT_OPS);
    const emitOpts = { durationMs: 1.5, app: 'tenant-a' };
    warm(
      (n) => {
        for (let i = 0; i < n; i += 1) emit(lib, 'opts', payload, emitOpts);
      },
      Math.min(EMIT_OPS, 50000),
    );
    const optsTiming = await timed(() => {
      for (let i = 0; i < EMIT_OPS; i += 1) emit(lib, 'opts', payload, emitOpts);
    }, EMIT_OPS);
    plainChannel.unsubscribe(plainListener);
    optsChannel.unsubscribe(optsListener);
    scenarios['emit-subscribed-plain'] = {
      envelopes: plainCount - Math.min(EMIT_OPS, 50000),
      ...plainTiming,
    };
    scenarios['emit-subscribed-opts'] = {
      envelopes: optsCount - Math.min(EMIT_OPS, 50000),
      ...optsTiming,
    };
  }

  // listeners-for
  {
    const lib = 'bench-lookup';
    class LookupListener {
      handle() {}
    }
    listenersMod.registerListenerRef(lib, 'tick', [LookupListener, 'handle'], {
      id: 'lookup-exact',
    });
    listenersMod.registerListenerRef(lib, /^tick/, [LookupListener, 'handle'], {
      id: 'lookup-regex',
    });
    listenersMod.registerListenerRef(lib, undefined, [LookupListener, 'handle'], {
      id: 'lookup-all',
    });
    let matched = listenersMod.listenersFor(lib, 'tick').length;
    warm(
      (n) => {
        for (let i = 0; i < n; i += 1) listenersMod.listenersFor(lib, 'tick');
      },
      Math.min(LOOKUP_OPS, 50000),
    );
    const timing = await timed(() => {
      for (let i = 0; i < LOOKUP_OPS; i += 1) {
        matched = listenersMod.listenersFor(lib, 'tick').length;
      }
    }, LOOKUP_OPS);
    scenarios['listeners-for'] = { matched, ...timing };
    listenersMod.resetListeners();
  }

  // listener dispatch: exact listener, unrelated event of same lib, and the listened event
  {
    const lib = 'bench-dispatch';
    class DispatchListener {
      handle() {}
    }
    const unrelatedChannel = getChannel(lib, 'unrelated');
    const wantedChannel = getChannel(lib, 'wanted');
    listenersMod.registerListenerRef(lib, 'wanted', [DispatchListener, 'handle']);
    let invokes = 0;
    const stop = dispatchMod.startListenerDispatch({
      invoke: async () => {
        invokes += 1;
      },
      onListenerError() {},
      onDeliveryError() {},
    });
    const unrelatedSubscribers = unrelatedChannel.hasSubscribers ? 1 : 0;
    const wantedSubscribers = wantedChannel.hasSubscribers ? 1 : 0;
    warm(
      (n) => {
        for (let i = 0; i < n; i += 1) emit(lib, 'unrelated', payload);
      },
      Math.min(LISTENER_OPS, 20000),
    );
    const unrelatedTiming = await timed(() => {
      for (let i = 0; i < LISTENER_OPS; i += 1) emit(lib, 'unrelated', payload);
    }, LISTENER_OPS);
    invokes = 0;
    warm(
      (n) => {
        for (let i = 0; i < n; i += 1) emit(lib, 'wanted', payload);
      },
      Math.min(LISTENER_OPS, 10000),
    );
    await new Promise((resolveTurn) => setImmediate(resolveTurn));
    invokes = 0;
    const wantedTiming = await timed(() => {
      for (let i = 0; i < LISTENER_OPS; i += 1) emit(lib, 'wanted', payload);
    }, LISTENER_OPS);
    await new Promise((resolveTurn) => setImmediate(resolveTurn));
    stop();
    listenersMod.resetListeners();
    scenarios['listener-unrelated'] = {
      unrelatedSubscribers,
      ...unrelatedTiming,
    };
    scenarios['listener-exact'] = {
      wantedSubscribers,
      invokes,
      ...wantedTiming,
    };
  }

  // trace-no-subscriber / trace-start-only
  {
    const lib = 'bench-trace';
    const perfNow = patchCounter(performance, 'now');
    try {
      warm(
        (n) => {
          for (let i = 0; i < n; i += 1) trace(lib, 'no-sub', () => 1);
        },
        Math.min(TRACE_OPS, 50000),
      );
      perfNow.reset();
      const timing = await timed(() => {
        for (let i = 0; i < TRACE_OPS; i += 1) trace(lib, 'no-sub', () => 1);
      }, TRACE_OPS);
      const perfNowCalls = perfNow.get();
      scenarios['trace-no-subscriber'] = { perfNowCalls, ...timing };
    } finally {
      perfNow.restore();
    }

    let startCount = 0;
    const startChannel = diagnostics_channel.channel(traceChannelNames(lib, 'start-only').start);
    const startListener = () => {
      startCount += 1;
    };
    startChannel.subscribe(startListener);
    const perfNowStart = patchCounter(performance, 'now');
    try {
      warm(
        (n) => {
          for (let i = 0; i < n; i += 1) trace(lib, 'start-only', () => 1, payload);
        },
        Math.min(TRACE_OPS, 50000),
      );
      startCount = 0;
      perfNowStart.reset();
      const timing = await timed(() => {
        for (let i = 0; i < TRACE_OPS; i += 1) trace(lib, 'start-only', () => 1, payload);
      }, TRACE_OPS);
      const perfNowCalls = perfNowStart.get();
      scenarios['trace-start-only'] = {
        perfNowCalls,
        envelopes: startCount,
        ...timing,
      };
    } finally {
      perfNowStart.restore();
      startChannel.unsubscribe(startListener);
    }
  }

  // recent-object / recent-string
  {
    const jsonStringify = patchCounter(JSON, 'stringify');
    const byteLength = patchCounter(Buffer, 'byteLength');
    try {
      for (const [name, lib, value] of [
        ['recent-object', 'bench-recent-object', payload],
        ['recent-string', 'bench-recent-string', 'ok'],
      ]) {
        const buffer = new recentMod.RecentEventsBuffer(500);
        buffer.start();
        warm(
          (n) => {
            for (let i = 0; i < n; i += 1) emit(lib, 'evt', value);
          },
          Math.min(RECENT_OPS, 2000),
        );
        jsonStringify.reset();
        byteLength.reset();
        let timing;
        try {
          timing = await timed(() => {
            for (let i = 0; i < RECENT_OPS; i += 1) emit(lib, 'evt', value);
          }, RECENT_OPS);
        } finally {
          buffer.stop();
        }
        scenarios[name] = {
          jsonStringifyCalls: jsonStringify.get(),
          byteLengthCalls: byteLength.get(),
          buffered: buffer.count,
          ...timing,
        };
      }
    } finally {
      jsonStringify.restore();
      byteLength.restore();
    }
  }

  // Redis relay scenarios (real Redis)
  if (REDIS_URL) {
    const common = {
      createRelay: relayMod.createDiagnosticsRedisRelay,
      getChannel,
      isRelayed: relayedMod.isRelayed,
      emit,
      events: REDIS_EVENTS,
      batches: 3,
    };
    scenarios['redis-forward-secret'] = await runRedisScenario(root, {
      ...common,
      lib: 'bench-redis-secret',
      auth: { secret: 'bench-relay-secret-0123456789' },
    });
    scenarios['redis-forward-appkey'] = await runRedisScenario(root, {
      ...common,
      lib: 'bench-redis-appkey',
      auth: { appKey: 'bench-app-key-0123456789' },
    });
  }

  resetRegistry();
  return {
    driver: REDIS_URL ? 'memory+redis' : 'memory',
    scenarios,
  };
}

async function compare(baseRoot, branchRoot) {
  const base = resolve(baseRoot);
  const branch = resolve(branchRoot);
  const rounds = { base: [], branch: [] };
  for (let roundIndex = 0; roundIndex < ROUNDS; roundIndex += 1) {
    const order =
      roundIndex % 2 === 0
        ? [
            ['base', base],
            ['branch', branch],
          ]
        : [
            ['branch', branch],
            ['base', base],
          ];
    for (const [label, root] of order) {
      const raw = execFileSync(
        process.execPath,
        [scriptPath, '--one-round', '--json', '--root', root],
        {
          encoding: 'utf8',
          env: process.env,
          stdio: ['ignore', 'pipe', 'inherit'],
        },
      );
      rounds[label].push(JSON.parse(raw));
    }
  }
  const summarize = (label, name, field) => {
    const values = rounds[label].map((roundData) => roundData.scenarios[name][field]);
    return {
      median: median(values),
      min: Math.min(...values),
      max: Math.max(...values),
      values,
    };
  };
  const scenarioNames = Object.keys(rounds.base[0].scenarios);
  const summary = {
    driver: rounds.base[0].driver,
    rounds: ROUNDS,
    scenarios: {},
  };
  for (const name of scenarioNames) {
    summary.scenarios[name] = {};
    const fields = Object.keys(rounds.base[0].scenarios[name]);
    for (const field of fields) {
      const baseStats = summarize('base', name, field);
      const branchStats = summarize('branch', name, field);
      const deltaPct =
        baseStats.median === 0
          ? 0
          : ((branchStats.median - baseStats.median) / baseStats.median) * 100;
      summary.scenarios[name][field] = {
        base: baseStats,
        branch: branchStats,
        deltaPct: round(deltaPct, 1),
      };
    }
  }
  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }
  console.log(`driver=${summary.driver} rounds=${summary.rounds} (median [min–max], interleaved)`);
  for (const name of scenarioNames) {
    console.log(`\n${name}`);
    for (const field of Object.keys(summary.scenarios[name])) {
      const item = summary.scenarios[name][field];
      console.log(
        `  ${field.padEnd(20)} base ${String(round(item.base.median)).padStart(8)} [${round(item.base.min)}–${round(item.base.max)}]  branch ${String(round(item.branch.median)).padStart(8)} [${round(item.branch.min)}–${round(item.branch.max)}]  ${item.deltaPct >= 0 ? '+' : ''}${item.deltaPct}%`,
      );
    }
  }
}

const compareIndex = args.indexOf('--compare');
if (compareIndex !== -1) {
  await compare(args[compareIndex + 1], args[compareIndex + 2]);
} else {
  const root = resolve(argValue('--root', repoRoot));
  const result = await runRound(root);
  if (jsonOut) process.stdout.write(`${JSON.stringify(result)}\n`);
  else console.log(JSON.stringify(result, null, 2));
}
