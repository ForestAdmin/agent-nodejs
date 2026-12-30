import fs from 'fs';
import path from 'path';

import { BusinessError } from '../../src/errors';
import refuseNetworkTokenPath from '../../src/services/token-path';

jest.mock('path', () => jest.requireActual('path').win32);

describe('refuseNetworkTokenPath with the paths of Windows', () => {
  const initialEnvironment = process.env;
  let links: Record<string, string>;
  let readlinkSync: jest.SpyInstance;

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

  beforeEach(() => {
    links = {};
    readlinkSync = jest.spyOn(fs, 'readlinkSync').mockImplementation(link => {
      if (!(String(link) in links)) throw new Error('EINVAL');

      return links[String(link)];
    });
  });

  afterEach(() => {
    process.env = initialEnvironment;
    jest.restoreAllMocks();
  });

  it.each([
    '\\\\server\\share',
    '//server/share',
    '/\\server\\share\\folder',
    '\\\\?\\UNC\\server\\share',
    '\\\\.\\UNC\\server\\share',
    '\\\\server',
    '//server',
    '\\\\?\\GLOBALROOT\\Device\\x',
    '\\??\\UNC\\server\\share',
  ])('should refuse the network folder %s of the project', tokenPath => {
    expect(check(tokenPath)).toThrow(BusinessError);
    expect(check(tokenPath)).toThrow(/saved on another machine, in .*set TOKEN_PATH in your shell/);
    expect(readlinkSync).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    '',
    'C:\\Users\\me',
    'D:\\tokens',
    '\\tokens',
    '\\\\?\\C:\\tokens',
    '//./D:/tokens',
  ])('should accept %p', tokenPath => {
    expect(check(tokenPath)).not.toThrow();
  });

  it.each(['./tokens', '.', '\\tokens'])(
    'should refuse the folder %s of a project on the network',
    tokenPath => {
      const { resolve } = path;
      jest
        .spyOn(path, 'resolve')
        .mockImplementation((...parts) => resolve('\\\\server\\share\\project', ...parts));

      expect(check(tokenPath)).toThrow(/on another machine, in \\\\server\\share\\/);
    },
  );

  it('should refuse a folder that names a drive but resolves to the network', () => {
    // the result depends on the version of Node.js
    jest
      .spyOn(path, 'resolve')
      .mockImplementation(folder => (folder === 'D:\\me' ? folder : '\\\\?\\UNC\\server\\share'));

    expect(check('//?/C:/tokens', { homeDirectory: 'D:\\me' })).toThrow(BusinessError);
  });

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

  describe('with links', () => {
    it.each([
      ['the folder', 'C:\\project\\tokens'],
      ['a parent folder', 'C:\\project'],
      ['.forest.d', 'C:\\project\\tokens\\.forest.d'],
      ['.forestrc', 'C:\\project\\tokens\\.forest.d\\.forestrc'],
      ['the .forestrc of older versions', 'C:\\project\\tokens\\.forestrc'],
    ])('should refuse a network target for %s', (_, link) => {
      links = { [link]: '\\\\server\\share' };

      expect(check('C:\\project\\tokens')).toThrow(/on another machine, in \\\\server\\share/);
    });

    it.each([
      '//server/share',
      '\\\\server',
      '\\\\server\\',
      '\\\\?\\UNC\\server\\share',
      '\\??\\GLOBALROOT\\Device\\x',
    ])('should refuse the target %s', target => {
      links = { 'C:\\project\\tokens': target };

      expect(check('C:\\project\\tokens')).toThrow(BusinessError);
    });

    it('should follow several links, relative ones included, without opening the last', () => {
      links = {
        'C:\\project\\tokens': '..\\other\\first',
        'C:\\other': 'D:\\data',
        'D:\\data\\first': '\\\\server\\share',
      };

      expect(check('C:\\project\\tokens')).toThrow(/on another machine, in \\\\server\\share\./);
      expect(readlinkSync).not.toHaveBeenCalledWith(expect.stringMatching(/^\\\\/));
    });

    it.each(['D:\\tokens', '\\\\?\\D:\\tokens', '..\\tokens2'])(
      'should accept the local target %s',
      target => {
        links = { 'C:\\project\\tokens': target };

        expect(check('C:\\project\\tokens')).not.toThrow();
      },
    );

    it('should follow the links of a target on a drive', () => {
      links = { 'C:\\project\\tokens': '\\\\?\\D:\\data', '\\\\?\\D:\\data': '\\\\server' };

      expect(check('C:\\project\\tokens')).toThrow(BusinessError);
    });

    it('should refuse links that lead to each other', () => {
      links = { 'C:\\a': 'C:\\b', 'C:\\b': 'C:\\a' };

      expect(check('C:\\a')).toThrow(BusinessError);
    });

    it('should not read the links of the home folder', () => {
      links = { 'C:\\Users\\me\\.forest.d': '\\\\server\\share' };

      expect(check('C:\\Users\\me')).not.toThrow();
    });
  });
});
