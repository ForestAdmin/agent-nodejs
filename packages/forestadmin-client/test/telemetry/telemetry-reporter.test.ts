import { ServerUtils } from '../../src';
import TelemetryReporter, {
  TELEMETRY_REPORT_INTERVAL_MS,
  sendTelemetryWindow,
} from '../../src/telemetry/telemetry-reporter';

type Window = { calls: number };

const flushPromises = async () => {
  for (let i = 0; i < 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
};

function setup(windows: Array<Window | null> = [{ calls: 1 }]) {
  const queue = [...windows];
  const takeWindow = jest.fn(() => (queue.length ? queue.shift() : null));
  const send = jest.fn<Promise<void>, [Window]>().mockResolvedValue(undefined);
  const logger = jest.fn();
  const reporter = new TelemetryReporter<Window>({ label: 'Tool', takeWindow, send, logger });

  return { reporter, takeWindow, send, logger };
}

describe('TelemetryReporter', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('sends the window it takes every 60 s', async () => {
    const { reporter, send } = setup([{ calls: 2 }]);
    reporter.start();

    jest.advanceTimersByTime(TELEMETRY_REPORT_INTERVAL_MS - 1);
    await flushPromises();
    expect(send).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    await flushPromises();

    expect(TELEMETRY_REPORT_INTERVAL_MS).toBe(60_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({ calls: 2 });
  });

  it('sends nothing when the runtime has no window to send', async () => {
    const { reporter, send } = setup([null]);
    reporter.start();

    jest.advanceTimersByTime(TELEMETRY_REPORT_INTERVAL_MS);
    await flushPromises();

    expect(send).not.toHaveBeenCalled();
  });

  it('drops a rejected window with a warning, without throwing, and sends the next one', async () => {
    const { reporter, send, logger } = setup([{ calls: 1 }, { calls: 2 }]);
    send.mockRejectedValueOnce(Object.assign(new Error('Service Unavailable'), { status: 503 }));
    reporter.start();

    jest.advanceTimersByTime(TELEMETRY_REPORT_INTERVAL_MS);
    await flushPromises();

    expect(logger).toHaveBeenCalledWith('Warn', 'Tool telemetry window dropped: send failed', {
      httpStatus: 503,
      error: 'Service Unavailable',
    });

    jest.advanceTimersByTime(TELEMETRY_REPORT_INTERVAL_MS);
    await flushPromises();

    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith({ calls: 2 });
  });

  it('warns and sends nothing when the window cannot be built', async () => {
    const { reporter, takeWindow, send, logger } = setup();
    takeWindow.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    reporter.start();

    jest.advanceTimersByTime(TELEMETRY_REPORT_INTERVAL_MS);
    await flushPromises();

    expect(send).not.toHaveBeenCalled();
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      'Tool telemetry window dropped: it could not be built',
      { error: 'boom' },
    );
  });

  it('keeps a tick from rejecting when the logger throws, and emits a process warning instead', async () => {
    const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const { reporter, send, logger } = setup();
    send.mockRejectedValueOnce(new Error('down'));
    logger.mockImplementation(() => {
      throw new Error('logger down');
    });
    reporter.start();

    jest.advanceTimersByTime(TELEMETRY_REPORT_INTERVAL_MS);

    await expect(flushPromises()).resolves.toBeUndefined();
    expect(emitWarning).toHaveBeenCalledWith('Tool telemetry reporter failed: logger down');
    emitWarning.mockRestore();
  });

  it('logs a send rejected with no error value without failing the tick', async () => {
    const { reporter, send, logger } = setup();
    send.mockRejectedValueOnce(null);
    reporter.start();

    jest.advanceTimersByTime(TELEMETRY_REPORT_INTERVAL_MS);
    await flushPromises();

    expect(logger).toHaveBeenCalledWith('Warn', 'Tool telemetry window dropped: send failed', {
      httpStatus: undefined,
      error: 'null',
    });
  });

  it('flushes the last window once when stopped, and sends nothing afterwards', async () => {
    const { reporter, send } = setup([{ calls: 3 }, { calls: 4 }]);
    reporter.start();

    await reporter.stop();
    await reporter.stop();
    jest.advanceTimersByTime(TELEMETRY_REPORT_INTERVAL_MS * 2);
    await flushPromises();

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({ calls: 3 });
  });

  it('starts a single timer when started twice', async () => {
    const { reporter, takeWindow } = setup([{ calls: 1 }]);
    reporter.start();
    reporter.start();

    jest.advanceTimersByTime(TELEMETRY_REPORT_INTERVAL_MS);
    await flushPromises();

    expect(takeWindow).toHaveBeenCalledTimes(1);
  });

  it('never keeps the process alive', () => {
    const unref = jest.fn();
    const setIntervalSpy = jest
      .spyOn(global, 'setInterval')
      .mockReturnValue({ unref } as unknown as NodeJS.Timeout);

    setup().reporter.start();

    expect(unref).toHaveBeenCalledTimes(1);
    setIntervalSpy.mockRestore();
  });
});

describe('sendTelemetryWindow', () => {
  it("posts the window unchanged to the runtime's telemetry route, within 5 s", async () => {
    const query = jest.spyOn(ServerUtils, 'query').mockResolvedValue(undefined);
    const window = { calls: 1 };

    await sendTelemetryWindow(
      { envSecret: 'env-secret', forestServerUrl: 'https://api.forestadmin.com' },
      'mcp-server',
      window,
    );

    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(
      { envSecret: 'env-secret', forestServerUrl: 'https://api.forestadmin.com' },
      'post',
      '/api/telemetry/mcp-server',
      {},
      window,
      5_000,
    );
    query.mockRestore();
  });

  it('rejects with the server error, without retrying', async () => {
    const error = Object.assign(new Error('Unauthorized'), { status: 401 });
    const query = jest.spyOn(ServerUtils, 'query').mockRejectedValue(error);

    await expect(
      sendTelemetryWindow({ envSecret: 's', forestServerUrl: 'https://x' }, 'mcp-server', {}),
    ).rejects.toBe(error);
    expect(query).toHaveBeenCalledTimes(1);
    query.mockRestore();
  });
});
