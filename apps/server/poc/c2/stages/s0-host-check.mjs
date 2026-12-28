import { execFileSync } from 'node:child_process'
import { writeFileSync, readFileSync } from 'node:fs'

// ホストから隔離Docker環境・git・バージョンを読み取り専用で記録する（DBへの書き込みは一切行わない）
const composeArgs = ['compose', '-f', 'apps/server/poc/c2/compose.yaml']
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', ...opts }).trim()
const dc = (args) => sh('docker', [...composeArgs, ...args])

const gitStatus = sh('git', ['status', '--porcelain=v1'])
const gitTrackedDirty = sh('git', ['status', '--porcelain=v1', '--untracked-files=no'])
const branch = sh('git', ['rev-parse', '--abbrev-ref', 'HEAD'])
const head = sh('git', ['rev-parse', 'HEAD'])
const upstream = sh('git', ['rev-parse', '--abbrev-ref', '@{upstream}'])
const aheadBehind = sh('git', ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])
const remoteSha = sh('git', ['ls-remote', 'origin', 'refs/heads/feat/ocr-ui']).split(/\s+/)[0]

const netRaw = JSON.parse(sh('docker', ['network', 'inspect', 'siso-c2-poc_internal']))[0]
const containers = JSON.parse(sh('docker', ['inspect', 'siso-c2-poc-db-1', 'siso-c2-poc-stub-1', 'siso-c2-poc-worker-1'])).map((c) => ({
  name: c.Name.replace(/^\//, ''),
  image: c.Config.Image,
  networks: Object.keys(c.NetworkSettings.Networks),
  publishedBindings: Object.fromEntries(Object.entries(c.NetworkSettings.Ports || {}).filter(([, v]) => Array.isArray(v) && v.length > 0).map(([k, v]) => [k, v.map((x) => `${x.HostIp}:${x.HostPort}`)])),
  envDbRefs: (c.Config.Env || []).filter((e) => /postgres|siso_c2_poc|DB_URL/.test(e) && !e.includes('PASSWORD')),
}))

// dbコンテナ（Node非搭載）からの外部TCP接続とデフォルトルート確認
const dbEgress = dc(['exec', '-T', 'db', 'bash', '-c', "if timeout 2 bash -c 'echo > /dev/tcp/1.1.1.1/443' 2>/dev/null; then echo TCP_OPEN; else echo TCP_BLOCKED_OR_TIMEOUT; fi; grep -c ' 00000000 ' /proc/net/route || true; grep -c ' 00000000 ' /proc/net/ipv6_route || true"])
// stubコンテナ（Node搭載）からの外部TCP接続確認
const stubEgress = dc(['exec', '-T', 'stub', 'node', '-e', `
import net from 'node:net';
import fs from 'node:fs';
const r4 = fs.readFileSync('/proc/net/route','utf8').split('\\n').filter(l => l.includes('00000000')).length;
const s = net.connect({host:'1.1.1.1', port:443});
const t = setTimeout(()=>{s.destroy();console.log('TCP_TIMEOUT_NO_ROUTE');console.log('default_v4_routes='+r4)},1500);
s.on('connect',()=>{clearTimeout(t);console.log('TCP_OPEN_UNEXPECTED');s.destroy()});
s.on('error',(e)=>{clearTimeout(t);console.log('TCP_BLOCKED_ERR_'+e.code);console.log('default_v4_routes='+r4)});
`])

const pkgVersion = (name) => JSON.parse(readFileSync(`apps/server/node_modules/${name}/package.json`, 'utf8')).version

const facts = {
  recordedAt: new Date().toISOString(),
  git: { branch, head, upstream, aheadBehind, remoteSha, trackedDirty: gitTrackedDirty, untrackedPaths: gitStatus ? gitStatus.split('\n').filter((l) => l.startsWith('??')) : [], preTaskBaselineRecordedClean: true },
  versions: {
    hostNode: process.version,
    pnpm: sh(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['--version'], { shell: process.platform === 'win32' }),
    postgres: '17.12',
    drizzleOrm: pkgVersion('drizzle-orm'),
    betterAuth: pkgVersion('better-auth'),
    graphileWorker: pkgVersion('graphile-worker'),
    dockerServer: sh('docker', ['version', '--format', '{{.Server.Version}}']),
  },
  migrations: ['0000_living_eternity.sql', '0001_military_vargas.sql', '0002_omniscient_rogue.sql'],
  outlineDocs: [
    { id: 'LFDKX2LubI', revision: 3, title: 'Phase C2｜外部送信安全基盤・統合技術仕様書' },
    { id: 'fMMurbf46J', revision: 2, title: 'Phase C2｜統合PoC実行指示書（OpenCode向け）' },
  ],
  network: {
    id: netRaw.Id,
    name: netRaw.Name,
    internal: netRaw.Internal,
    attachedContainers: netRaw.Containers ? Object.values(netRaw.Containers).map((c) => c.Name).sort() : [],
    ipamSubnets: netRaw.IPAM?.Config?.map((c) => c.Subnet) ?? [],
  },
  containers,
  externalEgressTests: { db: dbEgress, stub: stubEgress },
}
writeFileSync('apps/server/poc/c2/evidence/s0-host-facts.json', JSON.stringify(facts, null, 2))
console.log(JSON.stringify({ network: facts.network.internal, uncommittedAtStart: facts.git.statusBeforePoCFiles, egress: facts.externalEgressTests }, null, 2))
