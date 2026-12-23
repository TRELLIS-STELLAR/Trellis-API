// SPDX-License-Identifier: MIT

export type Role = 'owner' | 'admin' | 'member' | 'anonymous';

export interface CallerContext {
  subjectId?: string;
  roles: Role[];
}

export interface HiddenRecord {
  id: string;
  ownerId: string;
  hidden: boolean;
  payload: Record<string, unknown>;
}

export interface RecordStore {
  getById(id: string): Promise<HiddenRecord | null>;
}

export interface GatewayResult {
  status: number;
  attempts: number;
  body: Record<string, unknown>;
}

export interface HiddenRecordGatewayOptions {
  maxRetries?: number;
  baseBackoffMs?: number;
  /** Set true if existing API contracts mask hidden records as 404 to non-owners. */
  maskHiddenAsNotFound?: boolean;
}

const VALID_ID_RE = /^[a-zA-Z0-9_-]{3,64}$/;

export function createHiddenRecordGateway(
  store: RecordStore,
  options: HiddenRecordGatewayOptions = {},
) {
  const maxRetries = options.maxRetries ?? 2;
  const baseBackoffMs = options.baseBackoffMs ?? 5;
  const maskHiddenAsNotFound = options.maskHiddenAsNotFound ?? false;

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function readHiddenRecord(
    recordId: string,
    caller: CallerContext,
  ): Promise<GatewayResult> {
    if (!VALID_ID_RE.test(recordId)) {
      return {
        status: 400,
        attempts: 0,
        body: { error: 'INVALID_RECORD_ID' },
      };
    }

    if (!caller.subjectId || caller.roles.includes('anonymous')) {
      return {
        status: 401,
        attempts: 0,
        body: { error: 'UNAUTHORIZED' },
      };
    }

    let attempt = 0;
    let record: HiddenRecord | null = null;

    while (true) {
      attempt += 1;
      try {
        record = await store.getById(recordId);
        break;
      } catch (err) {
        const transient =
          err instanceof Error &&
          (err.message.includes('TRANSIENT') || err.message.includes('TIMEOUT'));
        if (!transient || attempt > maxRetries) {
          return {
            status: 503,
            attempts: attempt,
            body: { error: 'RECORD_STORE_UNAVAILABLE' },
          };
        }
        await sleep(baseBackoffMs * 2 ** (attempt - 1));
      }
    }

    if (!record) {
      return {
        status: 404,
        attempts: attempt,
        body: { error: 'NOT_FOUND' },
      };
    }

    if (record.hidden) {
      const isOwner = record.ownerId === caller.subjectId;
      const isAdmin = caller.roles.includes('admin');
      if (!isOwner && !isAdmin) {
        return maskHiddenAsNotFound
          ? { status: 404, attempts: attempt, body: { error: 'NOT_FOUND' } }
          : { status: 403, attempts: attempt, body: { error: 'FORBIDDEN' } };
      }
    }

    return {
      status: 200,
      attempts: attempt,
      body: { id: record.id, hidden: record.hidden, payload: record.payload },
    };
  }

  return { readHiddenRecord };
}

describe('Trellis-API hidden record authorization (#602)', () => {
  const hiddenRecord: HiddenRecord = {
    id: 'rec_hidden_01',
    ownerId: 'user_owner',
    hidden: true,
    payload: { secret: 'scoped-value' },
  };

  it('normal path: allows owner and admin to read hidden records', async () => {
    const store: RecordStore = {
      getById: jest.fn().mockResolvedValue(hiddenRecord),
    };
    const gateway = createHiddenRecordGateway(store);

    const ownerRes = await gateway.readHiddenRecord('rec_hidden_01', {
      subjectId: 'user_owner',
      roles: ['owner'],
    });
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.body.id).toBe('rec_hidden_01');

    const adminRes = await gateway.readHiddenRecord('rec_hidden_01', {
      subjectId: 'user_admin',
      roles: ['admin'],
    });
    expect(adminRes.status).toBe(200);
  });

  it('authorization path: denies anonymous and non-owner callers without leaking payload', async () => {
    const getById = jest.fn().mockResolvedValue(hiddenRecord);
    const gateway = createHiddenRecordGateway({ getById });

    const anonRes = await gateway.readHiddenRecord('rec_hidden_01', {
      roles: ['anonymous'],
    });
    expect(anonRes.status).toBe(401);
    expect(anonRes.attempts).toBe(0);
    expect(getById).not.toHaveBeenCalled();

    const memberRes = await gateway.readHiddenRecord('rec_hidden_01', {
      subjectId: 'user_other',
      roles: ['member'],
    });
    expect(memberRes.status).toBe(403);
    expect(memberRes.body).not.toHaveProperty('payload');
  });

  it('retry path: retries transient store failures for authorized callers and recovers', async () => {
    const getById = jest
      .fn()
      .mockRejectedValueOnce(new Error('TRANSIENT_POOL_EXHAUSTED'))
      .mockResolvedValueOnce(hiddenRecord);

    const gateway = createHiddenRecordGateway({ getById }, { maxRetries: 2, baseBackoffMs: 1 });
    const res = await gateway.readHiddenRecord('rec_hidden_01', {
      subjectId: 'user_owner',
      roles: ['owner'],
    });

    expect(res.status).toBe(200);
    expect(res.attempts).toBe(2);
    expect(getById).toHaveBeenCalledTimes(2);
  });

  it('failure path: returns 400 on invalid IDs and 503 after retry exhaustion', async () => {
    const getById = jest.fn().mockRejectedValue(new Error('TIMEOUT_READ'));
    const gateway = createHiddenRecordGateway({ getById }, { maxRetries: 1, baseBackoffMs: 1 });

    const badId = await gateway.readHiddenRecord('../etc/passwd', {
      subjectId: 'user_owner',
      roles: ['owner'],
    });
    expect(badId.status).toBe(400);
    expect(getById).not.toHaveBeenCalled();

    const outage = await gateway.readHiddenRecord('rec_hidden_01', {
      subjectId: 'user_owner',
      roles: ['owner'],
    });
    expect(outage.status).toBe(503);
    expect(outage.attempts).toBe(2);
  });
});