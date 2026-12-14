import {describe, expect, vi, test, beforeEach, afterEach, it} from 'vitest';
import fs from 'fs';
import handlebars from 'handlebars';
import os from 'os';
import path from 'path';
import * as io from '@actions/io';

import {Context} from '@docker/actions-toolkit/lib/context.js';
import {Docker} from '@docker/actions-toolkit/lib/docker/docker.js';
import {Exec} from '@docker/actions-toolkit/lib/exec.js';
import {Install as LimaInstall} from '@docker/actions-toolkit/lib/lima/install.js';

import {limaYamlData, limaUndockVersion} from '../src/assets.js';
import {Install, InstallSourceArchive, InstallSourceImage} from '../src/install.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-install-'));
  vi.spyOn(Context, 'tmpDir').mockReturnValue(tmpDir);
  vi.stubEnv('PATH', process.env.PATH);
  vi.stubEnv('RUNNER_TEMP', path.join(tmpDir, 'runner-temp'));
  vi.stubEnv('RUNNER_TOOL_CACHE', path.join(tmpDir, 'runner-tool-cache'));
});

vi.mock('@actions/io', {spy: true});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, {recursive: true, force: true});
});

const archive = (version: string, channel: string): InstallSourceArchive => {
  return {
    type: 'archive',
    version: version,
    channel: channel
  };
};

const image = (tag: string): InstallSourceImage => {
  return {
    type: 'image',
    tag: tag
  };
};

describe('download', () => {
  // prettier-ignore
  test.each([
    [archive('v19.03.14', 'stable'), 'linux'],
    [archive('v20.10.22', 'stable'), 'linux'],
    [archive('v20.10.22', 'stable'), 'darwin'],
    [archive('v20.10.22', 'stable'), 'win32'],
    [archive('v29.0.0-rc.1', 'test'), 'linux'],

    [image('master'), 'linux'],
    [image('master'), 'win32'],

    [image('27.3.1'), 'linux'],
    [image('27.3.1'), 'win32'],
  ])(
  'acquires %o of docker (%s)', async (source, platformOS) => {
    vi.spyOn(os, 'platform').mockReturnValue(platformOS as NodeJS.Platform);
    vi.spyOn(os, 'arch').mockReturnValue('x64');
    const install = new Install({
      source: source,
      runDir: tmpDir
    });
    const toolPath = await install.download();
    expect(fs.existsSync(toolPath)).toBe(true);
  }, 100000);
});

describe('install on macOS', () => {
  it.each([true, false])('sets up Docker with limactl already installed: %s', async installed => {
    vi.spyOn(os, 'platform').mockReturnValue('darwin');
    vi.spyOn(os, 'homedir').mockReturnValue(tmpDir);
    const which = vi.mocked(io.which);
    if (installed) {
      which.mockResolvedValueOnce('/usr/local/bin/limactl');
    } else {
      which.mockRejectedValueOnce(new Error('limactl not found'));
    }
    const download = vi.spyOn(LimaInstall.prototype, 'download').mockResolvedValue('lima.tar.gz');
    const install = vi.spyOn(LimaInstall.prototype, 'install').mockResolvedValue('/tmp/bin/limactl');
    vi.spyOn(Exec, 'exec').mockResolvedValue(0);
    vi.spyOn(Docker, 'exec').mockResolvedValue(0);

    await new Install({runDir: tmpDir}).install();

    expect(which).toHaveBeenCalledWith('limactl', true);
    expect(download).toHaveBeenCalledTimes(installed ? 0 : 1);
    expect(install.mock.calls).toEqual(installed ? [] : [['lima.tar.gz']]);
    expect(Exec.exec).toHaveBeenCalledWith('limactl', ['--version']);
  });
});

describe('getRelease', () => {
  it('returns latest docker GitHub release', async () => {
    const release = await Install.getRelease('latest');
    expect(release).not.toBeNull();
    expect(release?.tag_name).not.toEqual('');
  });

  it('returns v23.0.0 docker GitHub release', async () => {
    const release = await Install.getRelease('v23.0.0');
    expect(release).not.toBeNull();
    expect(release?.id).toEqual(91109643);
    expect(release?.tag_name).toEqual('v23.0.0');
    expect(release?.html_url).toEqual('https://github.com/moby/moby/releases/tag/v23.0.0');
  });

  it('returns v29.0.0-rc.1 docker GitHub release', async () => {
    const release = await Install.getRelease('v29.0.0-rc.1');
    expect(release).not.toBeNull();
    expect(release?.id).toEqual(252020476);
    expect(release?.tag_name).toEqual('docker-v29.0.0-rc.1');
    expect(release?.html_url).toEqual('https://github.com/moby/moby/releases/tag/docker-v29.0.0-rc.1');
  });

  it('unknown release', async () => {
    await expect(Install.getRelease('foo')).rejects.toThrow(
      new Error('Cannot find Docker release foo in releases JSON')
    );
  });
});

describe('limaImage', () => {
  it('returns custom images', () => {
    vi.stubEnv(
      'LIMA_IMAGES',
      `x86_64:https://cloud-images.ubuntu.com/releases/23.10/release-20231011/ubuntu-23.10-server-cloudimg-amd64.img@sha256:f6529be56da3429a56e4f5ef202bf4958201bc63f8541e478caa6e8eb712e635
aarch64:https://cloud-images.ubuntu.com/releases/23.10/release-20231011/ubuntu-23.10-server-cloudimg-arm64.img`
    );
    expect(Install.limaCustomImages()).toEqual([
      {
        location:
          'https://cloud-images.ubuntu.com/releases/23.10/release-20231011/ubuntu-23.10-server-cloudimg-amd64.img',
        arch: 'x86_64',
        digest: 'sha256:f6529be56da3429a56e4f5ef202bf4958201bc63f8541e478caa6e8eb712e635'
      },
      {
        location:
          'https://cloud-images.ubuntu.com/releases/23.10/release-20231011/ubuntu-23.10-server-cloudimg-arm64.img',
        arch: 'aarch64',
        digest: ''
      }
    ]);
  });
});

describe('limaYamlData', () => {
  it('renders the pinned undock version in the release URL', () => {
    const instance = handlebars.create();
    instance.registerHelper('stringify', function (obj) {
      return new instance.SafeString(JSON.stringify(obj));
    });
    const limaCfg = instance.compile(limaYamlData)({
      customImages: [],
      daemonConfig: {},
      dockerSock: '/tmp/docker.sock',
      gitCommit: 'master',
      srcType: 'image',
      srcArchiveVersion: '29.0.0',
      srcArchiveChannel: 'stable',
      srcImageTag: '29.0.0',
      undockVersion: limaUndockVersion
    });

    expect(limaCfg).toContain(
      `url="https://github.com/crazy-max/undock/releases/download/v${limaUndockVersion}/undock_${limaUndockVersion}_linux_$arch.tar.gz"`
    );
  });
});
