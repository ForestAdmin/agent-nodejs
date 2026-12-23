import { IncomingMessage } from 'http';
import { Socket } from 'net';
import nock from 'nock';

import {
  END_USER_HEADER,
  END_USER_ID_TAG,
  EndUserRefusedError,
  createRemoteAgentClient,
  endUserHeaderOf,
  resolveEndUser,
  withEndUserTags,
} from '../src/index';

const AGENT_URL = 'https://agent.example.com';

describe('END_USER_HEADER', () => {
  it('is the lower-cased X-Forest-End-User, as Node exposes request headers', () => {
    expect(END_USER_HEADER).toBe('x-forest-end-user');
  });
});

describe('resolveEndUser', () => {
  const refusalOf = (run: () => unknown): EndUserRefusedError => {
    try {
      run();
    } catch (error) {
      return error as EndUserRefusedError;
    }

    throw new Error('expected a refusal');
  };

  describe('on an identity that accepts an end user', () => {
    const accepted = (values: string[] | undefined) =>
      resolveEndUser({ acceptsEndUser: true, header: { values, agrees: true } });

    it('returns the id the header names', () => {
      expect(accepted(['user-42'])).toBe('user-42');
    });

    it('accepts an id of exactly 255 characters', () => {
      const id = 'a'.repeat(255);

      expect(accepted([id])).toBe(id);
    });

    it('accepts spaces and printable punctuation inside the id', () => {
      expect(accepted(['acme user:42/~x'])).toBe('acme user:42/~x');
    });

    it.each([
      ['no header', undefined],
      ['an empty list', []],
    ])('returns undefined for %s, served as the identity itself', (_, values) => {
      expect(accepted(values)).toBeUndefined();
    });

    it('throws, rather than naming no end user, for a caller that passes no header', () => {
      const outdated = { acceptsEndUser: true, headerValues: ['user-42'] } as never;

      expect(() => resolveEndUser(outdated)).toThrow(TypeError);
    });

    it('refuses a well-formed id when a host middleware changed the header', () => {
      const refusal = refusalOf(() =>
        resolveEndUser({ acceptsEndUser: true, header: { values: ['user-42'], agrees: false } }),
      );

      expect(refusal).toBeInstanceOf(EndUserRefusedError);
      expect(refusal.reason).toBe('invalid');
    });

    it.each([
      ['an empty value', ['']],
      ['a blank value', ['   ']],
      ['an id over 255 characters', ['a'.repeat(256)]],
      ['a control character', ['user\u000042']],
      ['a tab', ['user\t42']],
      ['a DEL character', ['user\u007f42']],
      ['a non-ASCII character', ['usér-42']],
      ['a comma, as a proxy merging a repeated header writes it', ['user-1, user-2']],
      ['the header sent twice', ['user-1', 'user-2']],
      ['an empty value sent twice', ['', '']],
    ])('refuses %s as invalid', (_, values) => {
      const refusal = refusalOf(() => accepted(values));

      expect(refusal).toBeInstanceOf(EndUserRefusedError);
      expect(refusal.reason).toBe('invalid');
    });

    it('never echoes the header value in its message', () => {
      const refusal = refusalOf(() => accepted(['someone@example.com,other']));

      expect(refusal.message).not.toContain('someone@example.com');
    });
  });

  describe('on an identity that does not accept an end user', () => {
    it('returns undefined when no header is sent', () => {
      expect(
        resolveEndUser({ acceptsEndUser: false, header: { values: undefined, agrees: true } }),
      ).toBeUndefined();
    });

    it('returns undefined for an empty list of values', () => {
      const header = { values: [], agrees: true };

      expect(resolveEndUser({ acceptsEndUser: false, header })).toBeUndefined();
    });

    it.each([
      ['a valid id', { values: ['user-42'], agrees: true }],
      ['an empty value', { values: [''], agrees: true }],
      ['an id a host middleware changed', { values: ['user-42'], agrees: false }],
    ])('refuses a header carrying %s as not accepted', (_, header) => {
      const refusal = refusalOf(() => resolveEndUser({ acceptsEndUser: false, header }));

      expect(refusal).toBeInstanceOf(EndUserRefusedError);
      expect(refusal.reason).toBe('not-accepted');
    });
  });
});

describe('endUserHeaderOf', () => {
  it('returns no value when the request carries no header', () => {
    expect(endUserHeaderOf({ headers: {}, headersDistinct: {} })).toEqual({
      values: undefined,
      agrees: true,
    });
  });

  it('returns the value received when the host left the header alone', () => {
    const request = {
      headers: { [END_USER_HEADER]: 'user-1' },
      headersDistinct: { [END_USER_HEADER]: ['user-1'] },
    };

    expect(endUserHeaderOf(request)).toEqual({ values: ['user-1'], agrees: true });
  });

  it('returns each value of a repeated header, which Node joins in headers', () => {
    const request = {
      headers: { [END_USER_HEADER]: 'user-1, user-2' },
      headersDistinct: { [END_USER_HEADER]: ['user-1', 'user-2'] },
    };

    expect(endUserHeaderOf(request)).toEqual({ values: ['user-1', 'user-2'], agrees: true });
  });

  it.each([
    ['sets', 'user-1', undefined],
    ['replaces', 'user-2', ['user-1']],
    ['deletes', undefined, ['user-1']],
  ])('disagrees when the host %s the header', (_, parsed, received) => {
    const request = {
      headers: { [END_USER_HEADER]: parsed },
      headersDistinct: { [END_USER_HEADER]: received },
    };

    expect(endUserHeaderOf(request)).toMatchObject({ agrees: false });
  });

  it('reads headers alone on an injected request, which has no headersDistinct', () => {
    expect(endUserHeaderOf({ headers: { [END_USER_HEADER]: 'user-1' } })).toEqual({
      values: ['user-1'],
      agrees: true,
    });
    expect(endUserHeaderOf({ headers: {} })).toEqual({ values: undefined, agrees: true });
  });

  it('reads headers alone when an adapter built the request without raw headers', () => {
    const request = new IncomingMessage(new Socket());
    request.headers = { [END_USER_HEADER]: 'user-1' };

    expect(endUserHeaderOf(request)).toEqual({ values: ['user-1'], agrees: true });
  });

  it('disagrees when the host sets the header on a request received with raw headers', () => {
    const request = new IncomingMessage(new Socket());
    request.rawHeaders = ['Host', 'example.com'];
    request.headers[END_USER_HEADER] = 'user-1';

    expect(endUserHeaderOf(request)).toEqual({ values: ['user-1'], agrees: false });
  });
});

describe('withEndUserTags', () => {
  it('sets the endUser.id tag next to the user tags', () => {
    expect(withEndUserTags({ team: 'support' }, 'user-42')).toEqual({
      team: 'support',
      [END_USER_ID_TAG]: 'user-42',
    });
  });

  it('drops the endUser namespace and names no end user when there is none', () => {
    expect(withEndUserTags({ team: 'support', 'EndUser.id': '1', 'endUser.plan': 'pro' })).toEqual({
      team: 'support',
    });
  });

  it('drops every user tag in the endUser namespace, whatever its case', () => {
    expect(
      withEndUserTags(
        { 'endUser.id': 'forged', 'endUser.accountId': '7', 'EndUser.id': 'forged', other: 'x' },
        'user-42',
      ),
    ).toEqual({ other: 'x', 'endUser.id': 'user-42' });
  });

  it('keeps a tag whose key only starts like the namespace', () => {
    expect(withEndUserTags({ endUserCount: '3' }, 'user-42')).toEqual({
      endUserCount: '3',
      'endUser.id': 'user-42',
    });
  });

  it('leaves the given tags untouched', () => {
    const tags = { 'endUser.id': 'forged' };

    withEndUserTags(tags, 'user-42');

    expect(tags).toEqual({ 'endUser.id': 'forged' });
  });
});

describe('RemoteAgentClient.assertResolvesEndUserScopes', () => {
  const client = () => createRemoteAgentClient({ agent: { url: AGENT_URL }, token: 'agent-token' });

  afterEach(() => nock.cleanAll());

  it('resolves when the agent advertises resolvesEndUserScopes, asking for no collection', async () => {
    let sentBody: unknown;
    let sentAuthorization: string | undefined;
    nock(AGENT_URL)
      .post('/forest/_internal/capabilities', body => {
        sentBody = body;

        return true;
      })
      .query(true)
      .reply(function reply() {
        sentAuthorization = this.req.headers.authorization as string;

        return [200, { agentCapabilities: { resolvesEndUserScopes: true }, collections: [] }];
      });

    await expect(client().assertResolvesEndUserScopes()).resolves.toBeUndefined();
    expect(sentBody).toEqual({ collectionNames: [] });
    expect(sentAuthorization).toBe('Bearer agent-token');
  });

  it.each([
    ['without the flag', { agentCapabilities: { canUseNestedConditionTree: true } }],
    ['with the flag false', { agentCapabilities: { resolvesEndUserScopes: false } }],
    ['with a truthy non-boolean flag', { agentCapabilities: { resolvesEndUserScopes: 'true' } }],
    ['without agentCapabilities', { collections: [] }],
  ])('refuses an agent answering %s', async (_, answer) => {
    nock(AGENT_URL).post('/forest/_internal/capabilities').query(true).reply(200, answer);

    await expect(client().assertResolvesEndUserScopes()).rejects.toMatchObject({
      constructor: EndUserRefusedError,
      reason: 'agent-cannot-enforce',
    });
  });

  it('refuses an agent that serves no capabilities route', async () => {
    nock(AGENT_URL).post('/forest/_internal/capabilities').query(true).reply(404, {});

    await expect(client().assertResolvesEndUserScopes()).rejects.toMatchObject({
      constructor: EndUserRefusedError,
      reason: 'agent-cannot-enforce',
    });
  });

  it('refuses an agent that cannot be reached', async () => {
    nock(AGENT_URL)
      .post('/forest/_internal/capabilities')
      .query(true)
      .replyWithError({ code: 'ECONNREFUSED' });

    await expect(client().assertResolvesEndUserScopes()).rejects.toMatchObject({
      constructor: EndUserRefusedError,
      reason: 'agent-cannot-enforce',
    });
  });

  it('asks an in-process agent through its dispatcher', async () => {
    const dispatcher = {
      request: jest.fn().mockResolvedValue({
        status: 200,
        body: { agentCapabilities: { resolvesEndUserScopes: true } },
      }),
    };
    const inProcess = createRemoteAgentClient({ agent: { dispatcher }, token: 'agent-token' });

    await expect(inProcess.assertResolvesEndUserScopes()).resolves.toBeUndefined();
    expect(dispatcher.request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'post',
        path: '/forest/_internal/capabilities',
        payload: { collectionNames: [] },
        headers: expect.objectContaining({ Authorization: 'Bearer agent-token' }),
      }),
    );
  });
});
