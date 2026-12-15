import {describe, expect, vi, test, beforeEach, afterEach, it} from 'vitest';
import * as child_process from 'child_process';
import fs from 'fs';
import fsp from 'fs/promises';
import handlebars from 'handlebars';
import os from 'os';
import path from 'path';
import * as io from '@actions/io';
import * as tc from '@actions/tool-cache';

import {Context} from '@docker/actions-toolkit/lib/context.js';
import {Docker} from '@docker/actions-toolkit/lib/docker/docker.js';
import {Exec} from '@docker/actions-toolkit/lib/exec.js';
import {Install as LimaInstall} from '@docker/actions-toolkit/lib/lima/install.js';
import {Undock} from '@docker/actions-toolkit/lib/undock/undock.js';
import {Util} from '@docker/actions-toolkit/lib/util.js';

import {limaDefaultVersion, undockDefaultVersion} from '../src/versions.js';
import {limaYamlData} from '../src/assets.js';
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
vi.mock('@actions/tool-cache', {spy: true});
vi.mock('child_process', {spy: true});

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

function localDownload(): Install {
  vi.spyOn(os, 'platform').mockReturnValue('linux');
  vi.spyOn(Undock.prototype, 'run').mockImplementation(async ({dist}) => {
    fs.writeFileSync(path.join(dist, 'docker'), 'fixture');
  });
  return new Install({source: image('master'), runDir: tmpDir});
}

it('sets executable permissions before caching the binaries', async () => {
  const instance = localDownload();
  const pending = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const chmod = vi.spyOn(fsp, 'chmod').mockImplementationOnce(() => {
    started.resolve();
    return pending.promise;
  });
  vi.mocked(tc.cacheDir).mockResolvedValueOnce(tmpDir);

  const download = instance.download();
  await Promise.race([started.promise, download]);
  expect(chmod).toHaveBeenCalledWith(expect.stringMatching(/docker$/), 0o755);
  expect(tc.cacheDir).not.toHaveBeenCalled();

  pending.resolve();
  await expect(download).resolves.toBe(tmpDir);
  expect(instance.toolDir).toBe(tmpDir);
});

it('propagates permission failures before caching or installing', async () => {
  const instance = localDownload();
  vi.spyOn(fsp, 'chmod').mockRejectedValueOnce(new Error('chmod failed'));
  await expect(instance.download()).rejects.toThrow('chmod failed');
  expect(tc.cacheDir).not.toHaveBeenCalled();
  await expect(instance.install()).rejects.toThrow('Run download first');
});

it('requires a completed download before installation', async () => {
  const instance = new Install({runDir: tmpDir});
  expect(() => instance.toolDir).toThrow('Run download first');
  await expect(instance.install()).rejects.toThrow('Run download first');
});

it('retries docker version while the daemon starts', async () => {
  const instance = localDownload();
  vi.mocked(tc.cacheDir).mockResolvedValueOnce(tmpDir);
  await instance.download();
  vi.mocked(io.which).mockResolvedValueOnce('/bin/bash');
  vi.mocked(child_process.spawn).mockReturnValueOnce(new child_process.ChildProcess());
  vi.spyOn(Util, 'sleep').mockResolvedValue(undefined);
  const probe = vi
    .spyOn(Exec, 'getExecOutput')
    .mockRejectedValueOnce(new Error('daemon unavailable'))
    .mockResolvedValueOnce({exitCode: 0, stdout: '', stderr: ''});
  vi.spyOn(Docker, 'exec').mockResolvedValue(0);
  await instance.install();
  expect(probe).toHaveBeenCalledTimes(2);
});

describe('install on macOS', () => {
  it.each([
    {installed: true, version: 'v2.3.0', downloads: []},
    {installed: false, version: undefined, downloads: [[limaDefaultVersion, true]]},
    {installed: false, version: '  ', downloads: [[limaDefaultVersion, true]]},
    {installed: false, version: ' v2.3.0 ', downloads: [['v2.3.0', true]]}
  ])(
    'sets up Docker with limactl installed=$installed and LIMA_VERSION=$version',
    async ({installed, version, downloads}) => {
      vi.stubEnv('LIMA_VERSION', version);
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

      const instance = new Install({runDir: tmpDir});
      vi.spyOn(Install, 'getRelease').mockResolvedValue({tag_name: 'v29.0.0'} as Awaited<
        ReturnType<typeof Install.getRelease>
      >);
      vi.mocked(tc.downloadTool).mockResolvedValueOnce('docker.tgz');
      vi.mocked(tc.extractTar).mockResolvedValueOnce(tmpDir);
      vi.mocked(tc.cacheDir).mockResolvedValueOnce(tmpDir);
      await instance.download();
      await instance.install();

      expect(which).toHaveBeenCalledWith('limactl', true);
      expect(download.mock.calls).toEqual(downloads);
      expect(install.mock.calls).toEqual(installed ? [] : [['lima.tar.gz']]);
      expect(Exec.exec).toHaveBeenCalledWith('limactl', ['--version']);
    }
  );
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
      srcImageTag: '29.0.0'
    });

    expect(limaCfg).toContain(
      `url="https://github.com/crazy-max/undock/releases/download/${undockDefaultVersion}/undock_${undockDefaultVersion.slice(1)}_linux_$arch.tar.gz"`
    );
  });
});
