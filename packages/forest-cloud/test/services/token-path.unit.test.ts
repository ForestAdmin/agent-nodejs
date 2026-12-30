import path from 'path';

import { BusinessError } from '../../src/errors';
import refuseNetworkTokenPath from '../../src/services/token-path';

// kept before the mocks: one of them is path.resolve itself
const resolveOn = { posix: path.posix.resolve, windows: path.win32.resolve };

describe('refuseNetworkTokenPath', () => {
  const initialEnvironment = process.env;

  const check = (
    tokenPath: string | undefined,
    { userTokenPath, homeDirectory = 'C:\\Users\\me' }: Record<string, string> = {},
  ) => {
    process.env = { ...(tokenPath !== undefined && { TOKEN_PATH: tokenPath }) };

    return () =>
      refuseNetworkTokenPath({
        variables: { ...(userTokenPath && { TOKEN_PATH: userTokenPath }) },
        homeDirectory,
        temporaryDirectory: 'C:\\Temp',
      });
  };

  afterEach(() => {
    process.env = initialEnvironment;
    jest.restoreAllMocks();
  });

  describe('with the paths of Windows', () => {
    beforeEach(() => {
      jest.spyOn(path, 'resolve').mockImplementation(resolveOn.windows);
    });

    it.each([
      '\\\\server\\share',
      '//server/share',
      '/\\server\\share\\folder',
      '\\\\?\\UNC\\server\\share',
      '\\\\.\\UNC\\server\\share',
    ])('should refuse the network folder %s of the project', tokenPath => {
      expect(check(tokenPath)).toThrow(BusinessError);
      expect(check(tokenPath)).toThrow(
        /sets TOKEN_PATH to the network folder .*set TOKEN_PATH in your shell/,
      );
    });

    it.each([undefined, '', 'C:\\Users\\me', 'D:\\tokens', '\\tokens'])(
      'should accept %p',
      tokenPath => {
        expect(check(tokenPath)).not.toThrow();
      },
    );

    it('should accept a network folder that the user chose', () => {
      expect(check('\\\\server\\share', { userTokenPath: '\\\\server\\share' })).not.toThrow();
    });

    it('should accept a home folder on the network, as bootstrap writes it', () => {
      const homeDirectory = '\\\\server\\homes\\me';

      expect(check(homeDirectory, { homeDirectory })).not.toThrow();
    });

    it('should refuse another folder of the server that holds the home folder', () => {
      expect(check('\\\\server\\homes\\other', { homeDirectory: '\\\\server\\homes\\me' })).toThrow(
        BusinessError,
      );
    });
  });

  it('should accept every folder where such paths are local', () => {
    jest.spyOn(path, 'resolve').mockImplementation(resolveOn.posix);

    expect(check('//server/share', { homeDirectory: '/home/me' })).not.toThrow();
  });
});
