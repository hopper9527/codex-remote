import { randomUUID } from 'node:crypto';

// Deliberately has no network implementation, filesystem persistence or fallback.
export const state = {};
export function resetMocks() {
  Object.assign(state, {
    preferences: new Map(), durablePreferences: new Map(), preferencesWrites: [],
    preferencesFlushes: 0, preferencesPutError: null, preferencesFlushError: null,
    secrets: new Map(), assetAddCalls: [], assetQueryCalls: [], assetRemoveCalls: [],
    assetAddBuffers: [], assetQueryBuffers: [], assetAddError: null, assetQueryError: null,
    assetRemoveError: null, assetQueryGate: null, requests: [], sessions: [], sessionCloses: 0,
    sessionRecords: [], diagnosticLogs: [], sessionCreateError: null, requestCreateError: null,
    handler: null
  });
}
resetMocks();

export const common = {};
export class BusinessError extends Error {}
export const hilog = {
  warn(domain, tag, format, ...values) { state.diagnosticLogs.push({ domain, tag, format, values }); }
};
export const preferences = {
  async getPreferences() {
    return {
      async get(name, fallback) { return state.preferences.get(name) ?? fallback; },
      async put(name, value) {
        state.preferencesWrites.push({ name, value });
        if (state.preferencesPutError) throw state.preferencesPutError;
        state.preferences.set(name, value);
      },
      async flush() {
        state.preferencesFlushes++;
        if (state.preferencesFlushError) throw state.preferencesFlushError;
        state.durablePreferences = new Map(state.preferences);
      }
    };
  }
};

export const util = {
  generateRandomUUID: () => randomUUID(),
  TextEncoder: class { encodeInto(value) { return new TextEncoder().encode(value); } },
  TextDecoder: { create: () => ({ decodeToString: value => new TextDecoder().decode(value) }) }
};

const Tag = Object.freeze({ ALIAS: 'alias', SECRET: 'secret', ACCESSIBILITY: 'accessibility',
  REQUIRE_PASSWORD_SET: 'requirePasswordSet', SYNC_TYPE: 'syncType',
  CONFLICT_RESOLUTION: 'conflictResolution', RETURN_TYPE: 'returnType' });
const aliasOf = attributes => new TextDecoder().decode(attributes.get(Tag.ALIAS));
const cloneAttributes = attributes => new Map([...attributes].map(([key, value]) =>
  [key, value instanceof Uint8Array ? value.slice() : value]));

export const asset = {
  Tag, Accessibility: { DEVICE_UNLOCKED: 'deviceUnlocked' }, SyncType: { NEVER: 'never' },
  ConflictResolution: { OVERWRITE: 'overwrite' }, ReturnType: { ALL: 'all' },
  async add(attributes) {
    state.assetAddCalls.push(cloneAttributes(attributes));
    state.assetAddBuffers.push(attributes.get(Tag.SECRET));
    if (state.assetAddError) throw state.assetAddError;
    state.secrets.set(aliasOf(attributes), attributes.get(Tag.SECRET).slice());
  },
  async query(attributes) {
    state.assetQueryCalls.push(cloneAttributes(attributes));
    if (state.assetQueryGate) await state.assetQueryGate;
    if (state.assetQueryError) throw state.assetQueryError;
    const stored = state.secrets.get(aliasOf(attributes));
    if (!stored) throw Object.assign(new Error('synthetic asset not found'), { code: 24000002 });
    const bytes = stored.slice();
    state.assetQueryBuffers.push(bytes);
    return [new Map([[Tag.SECRET, bytes]])];
  },
  async remove(attributes) {
    state.assetRemoveCalls.push(cloneAttributes(attributes));
    if (state.assetRemoveError) throw state.assetRemoveError;
    if (!state.secrets.delete(aliasOf(attributes))) {
      throw Object.assign(new Error('synthetic asset not found'), { code: 24000002 });
    }
  }
};

class Request {
  constructor(url, method, headers, body = '') {
    if (state.requestCreateError) throw state.requestCreateError;
    Object.assign(this, { url, method, headers, body });
  }
}
export const rcp = {
  Request,
  createSession(options) {
    if (state.sessionCreateError) throw state.sessionCreateError;
    state.sessions.push(options);
    const record = { requests: [], closed: false, closeCalls: 0 };
    state.sessionRecords.push(record);
    return {
      async fetch(request) {
        if (record.closed) throw new Error('Synthetic RCP session is closed');
        record.requests.push(request);
        state.requests.push(request);
        if (!state.handler) throw new Error('A synthetic bridge handler is required; no real network is available.');
        const reply = await state.handler(request);
        const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
        return { statusCode: reply.status ?? 200,
          body: new TextEncoder().encode(body).buffer, toString: () => {
            if (reply.decodeError) throw reply.decodeError;
            return body;
          } };
      },
      close() { record.closed = true; record.closeCalls++; state.sessionCloses++; }
    };
  }
};

export const connection = { createNetConnection: () => ({ on() {}, register() {}, unregister() {} }) };
