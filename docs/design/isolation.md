# Isolation design note (issues #11 and #12)

## Summary

For #12, Contagents should get a small helper of its own, called the gate here, that holds the Docker socket and offers about fifteen named operations. The router never sends a Docker spec. It sends a run ID, an image digest and folder keys, and the gate builds every `docker` argument itself from the same code that `runner.ts` uses today. On Linux with rootful Docker, the router then runs as a separate `contagents` user outside the `docker` group. This is the only setup where the gate is a real boundary. On macOS with Colima, and with rootless Docker, the socket already equals the owner's account, so the gate there guards against router bugs and gives little against a compromised router. Generic socket proxies and authorization plugins are weaker fits, and the note explains why below.

For #11, Contagents should support Kata Containers 3 on the Ubuntu laptop through Docker's `runtimes` setting, with the runtime-rs shim and QEMU. The `runtime` config key already passes any registered name, so the work is mostly testing, a doctor check and README text. Firecracker is a poor fit because it has no shared filesystem, and firecracker-containerd is archived. The M1 Pro cannot nest virtualisation, so macOS stays on gVisor inside Colima. Apple's `container` tool gives one VM per container on macOS 26, but on macOS 15 its containers cannot reach one another, which breaks the broker design.

## Issue #12. Less privileged Docker access

### Problem

`src/docker.ts` runs the `docker` CLI as the router's user. Anyone who can use the Docker socket can start a privileged container that mounts `/`, so the router is equivalent to root on a rootful Linux host. A bug in plan handling, or code execution in the router, therefore becomes host root.

### Constraints

The router is TypeScript with no runtime dependencies, and the gate should be the same. It must work on Linux with rootful Docker, rootless Docker and SELinux, and on macOS with Colima. Agent runs stream stdin and stdout through `docker start -ai`, so the gate must carry a two-way stream. The router reads folder listings in `src/planner.ts` and needs the HMAC secret to sign run tokens.

The code uses these Docker operations today.

| Caller | Operations |
|---|---|
| `Runner.start` | `info`, `build` (broker image), `network inspect` and `network create` (egress), `run -d` (broker with `--env-file` and a bind mount of `state/broker`), `logs` (readiness) |
| `Runner.startRegistry`, `collectGarbage` | `inspect` (registry env), `rm -f`, `start`, `run -d` (registry on 127.0.0.1 with a named volume), `exec registry garbage-collect`, `restart` |
| `Runner.sweep` | `ps -aq --filter label`, `rm -f`, `network ls`, `network rm`, `volume ls`, `volume rm` |
| `Runner.run`, `converse` | `volume create` (local driver with `o=bind,device=<folder>`), `network create --internal`, `network connect --alias broker`, `inspect` (broker IP), `create` (agent), `start -ai`, `rm -f`, `network disconnect`, `network rm`, `volume rm` |
| `Runner.brokerCalls` | `logs --since` on the broker |
| `Images` | `image inspect`, `build` (base from `image/`, packages from a generated Dockerfile on stdin), `pull`, `push`, `rmi`, `images` |
| `doctor.ts`, `setup.ts`, `cli.ts` | `info`, `version`, `image inspect`, `run --rm --network none` (folder check) |

Two of these are as dangerous as `containers/create`. A local volume with `o=bind` mounts any host path, and a build runs arbitrary `RUN` steps.

### Options

**A purpose-built gate.** It protects against any container, volume or build the router did not mean to make, because the router can only name Contagents operations with typed arguments. It does not protect when the router runs as a user that can also reach the socket or edit the gate's config, and it cannot enforce per-principal policy unless `authorize` moves into it. It costs about 400 lines and one more service to install. There is no external evidence for this option because it is ours to write.

**Path-filtering socket proxies.** Tecnativa docker-socket-proxy allows or denies API sections by URL prefix, and with `POST` enabled any write in an allowed section passes ([Tecnativa](https://github.com/Tecnativa/docker-socket-proxy)). Contagents needs `containers/create`, so this protects nothing that matters here.

**Body-filtering socket proxies.** Sockguard inspects `POST /containers/create` and blocks privileged containers, host networking and bind mounts outside an allowlist, and it also checks local volume `device` options, exec and build bodies ([Sockguard](https://github.com/CodesWhat/sockguard)). wollomatic/socket-proxy can restrict bind mount sources to listed folders, but that is opt-in and the docs I found do not mention a privileged check ([socket-proxy](https://github.com/wollomatic/socket-proxy)). A body filter protects against the classic escapes. It does not stop a container on another network, an image outside our registry, a missing `--cap-drop ALL`, or any field the filter forgot, because it checks a deny list against Docker's large `HostConfig`. Sockguard had 19 stars when I checked, which makes it a young Go dependency sitting on a root-equivalent socket.

**Docker authorization plugins.** The daemon sends each request to the plugin, and only JSON bodies are visible to it ([Docker docs](https://docs.docker.com/engine/extend/plugins_authorization/)). opa-docker-authz evaluates Rego policies and needs TLS to know which user is calling ([opa-docker-authz](https://github.com/open-policy-agent/opa-docker-authz)). Without TLS, the policy applies to every client of the daemon, including the owner's own `docker` use. The body hand-off has been bypassed twice, by a zero-length body in CVE-2024-41110 ([Docker advisory](https://www.docker.com/blog/docker-security-advisory-docker-engine-authz-plugin)) and by bodies over 1 MB in CVE-2026-34040, fixed in Engine 29.3.1 ([NVD](https://nvd.nist.gov/vuln/detail/cve-2026-34040)). Installing a plugin also means changing `daemon.json`, which Colima rewrites on start.

**Rootless Docker.** The daemon and its containers run inside a user namespace owned by an ordinary user ([Docker docs](https://docs.docker.com/engine/security/rootless/)). It protects host root. It does not protect the owner's account, because a socket holder can still mount `~/.ssh` or any file the owner can read. Contagents already supports it, so it costs nothing.

**A separate router user.** On its own it does nothing, because the router needs the socket and the `docker` group is root. Combined with the gate, it is what makes the gate a boundary, since the router then cannot reach the socket, edit `config.json` or read the owner's files. It costs a system service, a system user and moving state out of `~/.contagents`.

On macOS, Colima mounts `$HOME` writable by default ([Colima defaults](https://github.com/abiosoft/colima/blob/main/embedded/defaults/colima.yaml)), so a socket holder gets root in the VM and write access to the owner's home folder. That equals the owner's account, which a router running as the owner already has.

### Recommendation

Build the gate and use it on every platform, so there is one code path. Document the separate-user install for rootful Linux as the configuration that closes #12. On macOS and rootless Linux, say plainly that the gate catches router bugs and that a compromised router still has the owner's account.

### Design

**Components.** `src/gate.ts` is a new `node:http` server on a Unix socket. It moves the Docker code out of `runner.ts` and `images.ts` mostly as it is. The router gets `src/gateClient.ts`, which replaces `docker()` calls in those two files with calls to the gate. The gate reads `config.json` and `secrets.env` itself, from a path the router cannot write.

**Interface.** Every body is JSON with a fixed schema, and unknown fields are refused.

| Route | Body | Does |
|---|---|---|
| `GET /v1/info` | none | Returns rootless, SELinux, runtimes and server version |
| `POST /v1/start` | `{ hmac }` | Sweeps, starts the registry, builds and starts the broker with `secrets.env` |
| `POST /v1/runs` | `{ id, image, folders, args, env }` | Creates volumes, the internal network and the container |
| `POST /v1/runs/:id/attach` | stream | Pipes the request body to stdin and stdout to the response |
| `DELETE /v1/runs/:id` | none | Removes the container, network and volumes |
| `GET /v1/broker/logs` | `?since=` | Returns broker log lines |
| `POST /v1/images/base` | `{ noCache }` | Builds the base image |
| `POST /v1/images/build` | `{ packages, noCache }` | Builds from catalogue names, pushes, returns the digest ref |
| `POST /v1/images/pull`, `DELETE /v1/images` | `{ ref }` | Pulls or removes one image |
| `GET /v1/images` | none | Lists Contagents tags |
| `POST /v1/registry/gc` | none | Runs garbage collection and restarts the registry |
| `GET /v1/folders/:key` | none | Returns file types, for the planner |
| `POST /v1/check-folder` | `{ name }` | Runs the doctor's folder check |

**Validation.** The gate checks that `id` is lowercase hex of the fixed length, so names and labels stay in the `contagents-<instance>-` space. `image` must be the base tag or `127.0.0.1:<registryPort>/contagents@sha256:<64 hex>`. Each folder key must pass the same segment rule as `policy.ts` and name a folder in the gate's own config, and the mode must be `ro` or `rw`. `env` may hold only `CTA_TOKEN` and `CTA_MODELS_JSON`, with size limits. `args` are pi arguments after the image name, limited in count and length, and they cannot change Docker settings. The gate always adds `HARDEN`, the memory, CPU and PID limits, `--log-driver none`, the run network, the configured runtime and a user ID it computes itself. Package builds accept catalogue names only, and the gate writes the Dockerfile with `dockerfile()` from `images.ts`. Containers, networks and volumes are only removed when they carry the instance label.

**Authentication.** The socket lives in `/run/contagents/gate.sock` inside a directory with mode `0750`, owned by the gate user and the `contagents` group. Directory permissions are the check, because Node's `net` module documents no way to read a peer's user ID ([Node docs](https://nodejs.org/api/net.html)). The gate also requires a bearer token from a `0640` file, so a misconfigured directory alone does not open it.

**Installation.** On Linux, `contagents service install --split` writes two system units with `sudo`. `contagents-gate.service` runs as the owner with `SupplementaryGroups=docker` and `RuntimeDirectory=contagents`. `contagents.service` runs as `User=contagents`, with state in `/var/lib/contagents` and `ProtectHome=read-only`. On macOS, `service install` adds a second LaunchAgent for the gate under the owner, and the router keeps running as the owner. The existing `plist()` and `unit()` helpers in `src/service.ts` cover both.

**What the router still holds.** The router signs run tokens with the HMAC secret, so a compromised router can mint tokens for any configured service rule. It decides which configured folders a run gets, so it can mount any configured folder read-write for any caller. It sees queries, answers and the SQLite history. It can push any image to the registry on 127.0.0.1, although that image still runs hardened.

**Code touch points.** `src/runner.ts` moves into the gate, except `converse()`, which reads the attach stream. `src/images.ts` keeps its cache logic and calls the gate for `build`, `pull`, `push` and `rmi`. `src/doctor.ts` `checkDocker` and `checkConfig` call `/v1/info` and `/v1/check-folder`. `src/planner.ts` asks the gate for folder file types. `src/cli.ts` waits for the gate instead of `docker version`. `src/server.ts` keeps calling `runner` methods with the same names.

### Threats it still leaves

A bug in the gate is root on rootful Linux, so the gate must stay small and reviewed. Any user in the `docker` group, including the owner, still has the socket. A router running as the owner, which is the macOS default, can edit `config.json` and widen the gate's folder list. Kernel escapes from agent containers are unchanged and belong to #11. A malicious catalogue spec still runs as root in a build container.

### Test plan

Run `test/docker.test.ts` with the router process started with `DOCKER_HOST=unix:///nonexistent`, so every Docker call must go through the gate. Add these tests.

```ts
test('the gate refuses specs it did not build', async () => {
  const good = { id: 'a'.repeat(16), image: baseTag, folders: { ro: 'ro' }, args: [], env: {} };
  for (const bad of [{ ...good, privileged: true }, { ...good, network: 'host' }, { ...good, folders: { ...good.folders, '../etc': 'ro' } },
    { ...good, folders: { nope: 'ro' } }, { ...good, image: 'alpine' }, { ...good, env: { LD_PRELOAD: 'x' } }, { ...good, id: 'x; rm' }])
    assert.equal((await gate('POST', '/v1/runs', bad)).status, 400, JSON.stringify(bad));
  assert.equal((await gate('POST', '/v1/runs', good, 'wrong-token')).status, 401);
});

test('every container the gate makes is hardened', async () => {
  plan = P({ folders: { ro: 'ro' } }); calls = [bash('sleep 3')];
  const r = run(); await eventually(() => !!tryDk('ps', '-q', '--filter', 'label=contagents.run=test'), 'no run');
  const h = JSON.parse(dk('inspect', '-f', '{{json .HostConfig}}', tryDk('ps', '-q', '--filter', 'label=contagents.run=test')));
  assert.equal(h.Privileged, false); assert.deepEqual(h.CapDrop, ['ALL']); assert.equal(h.ReadonlyRootfs, true);
  assert.match(h.NetworkMode, /^contagents-test-/); assert.ok(h.SecurityOpt.includes('no-new-privileges'));
  assert.equal((await r).code, 200);
});
```

### Open questions

Should `authorize` move into the gate so it also enforces per-principal folders? That would close the widest remaining gap but doubles the gate's size. Does the owner want the split install on the Ubuntu laptop, where Docker is rootful today?

### Rough effort

The gate, client and tests take about four days. The split Linux install and README take two more days.

## Issue #11. Micro-VM runtime

### Problem

With runc, agents share the host kernel. gVisor narrows a kernel escape to a gVisor bug. A micro-VM puts a guest kernel and hardware virtualisation between the agent and the host.

### Constraints

The runtime must work with Docker Engine 29, `--read-only`, `--cap-drop ALL`, `--user`, the resource limits, writable bind mounts, `volume-subpath` volumes, `--internal` networks with isolated gateway mode, `--add-host` and `docker start -ai`. The Ubuntu laptop has Intel VT-x. The Mac runs Docker inside a Colima `vz` VM on an M1 Pro.

### Options

**Kata Containers with QEMU or Dragonball.** It protects against guest kernel exploits reaching the host kernel, since an escape needs a bug in the VMM or KVM. It does not protect against anything the broker or a writable folder allows by design. Kata documents that Docker 26 and newer launch the Kata shim directly from a `runtimes` entry in `daemon.json`, installed from the release tarball into `/opt/kata`, and it needs VT-x, `/dev/kvm`, `vhost_vsock` and `vhost_net` ([Kata install](https://kata-containers.github.io/kata-containers/installation/)). So `--runtime kata` works with Docker, and containerd does not need to be driven directly. Kata does not support `--net=host` or sharing another container's network namespace ([Kata limitations](https://github.com/kata-containers/kata-containers/blob/main/docs/Limitations.md)). Contagents uses neither. Host files reach the guest through a shared filesystem, and with virtio-fs the runtime starts one `virtiofsd` per VM on the host ([Kata storage](https://kata-containers.github.io/kata-containers/design/architecture/storage)). The cost is startup and memory. One paper measured 1,913 ms for Kata against 572 ms for runc and 684 ms for gVisor on KVM on a bare-metal Xeon ([Edera paper](https://arxiv.org/html/2501.04580v2)). A nested benchmark measured 180 MiB idle host memory per Kata pod against 31 MiB for gVisor and 5 MiB for runc ([Computingforgeeks](https://computingforgeeks.com/gvisor-vs-kata-containers-vs-runc/)).

**Firecracker.** Firecracker boots in under 125 ms with under 5 MiB of overhead, and it offers only virtio-net, virtio-block, vsock, a serial console and a keyboard controller ([Firecracker](https://firecracker-microvm.github.io/)). It has no virtio-fs, so Kata with Firecracker uses block devices and needs the devmapper snapshotter ([CloudKernels](https://cloudkernels.github.io/posts/kata-fc-k3s-k8s)). Writable folder grants would not reach the host. firecracker-containerd was archived on 10 November 2026 ([firecracker-containerd](https://github.com/firecracker-microvm/firecracker-containerd)). This option protects as well as Kata but cannot run Contagents' mounts.

**gVisor, already supported.** It protects the host kernel by serving system calls from a user-space kernel ([gVisor](https://gvisor.dev)). It does not protect against a gVisor bug followed by a host kernel bug. It runs inside Colima on the Mac, which Kata cannot.

**macOS.** Apple requires an M3 for nested virtualisation ([Apple forums](https://developer.apple.com/forums/thread/756723)), and Colima's own config says nested virtualisation requires an M3 and `vz` ([Colima defaults](https://github.com/abiosoft/colima/blob/main/embedded/defaults/colima.yaml)). This M1 Pro therefore cannot run Kata inside Colima. Apple's Containerization framework runs each Linux container in its own lightweight VM and needs macOS 26 ([Containerization](https://github.com/apple/containerization)). The `container` tool runs on macOS 15 with limits, and there containers are isolated from one another and `--network` is an error ([container overview](https://github.com/apple/container/blob/main/docs/technical-overview.md)). An agent could not reach the broker container, and the tool does not speak the Docker API.

### Recommendation

Add Kata on Linux as a documented runtime, using runtime-rs with QEMU as Kata's own example does. Keep gVisor as the macOS runtime. Revisit Apple's `container` as a separate backend once the Mac runs macOS 26.

### Design

No new component is needed. The owner installs Kata, adds `"kata"` to `daemon.json`, and sets `"runtime": "kata"` in `config.json`. Touch points are small.

`src/runner.ts` `Runner.run` computes `asRoot` from rootless and macOS gVisor. If Kata's virtio-fs passes host owners through, Linux Kata needs no change, and the first test run decides it. The `/etc/hosts` entry for the broker, added for gVisor, also covers a guest that does not use Docker's DNS.

`src/doctor.ts` `checkConfig` gets a runtime-neutral fix message and, when the runtime name starts with `kata`, a check that `/dev/kvm` exists.

`src/setup.ts` keeps detecting only `runsc`, because Kata is an explicit choice.

The README gets a "Sandboxing agents with Kata" section with the tarball install, the `daemon.json` lines, the measured startup times and a statement that Macs before M3 cannot run it.

### Threats it still leaves

The VMM, `virtiofsd` and KVM become the attack surface. A writable folder is still writable, and the broker still forwards what a run's token allows. The broker and registry stay on runc. The Mac keeps gVisor's weaker boundary.

### Test plan

Run `CTA_TEST_RUNTIME=kata npm test` on the Ubuntu laptop. The existing tests for granted modes, no route out, concurrent runs and subfolder symlinks cover the bind mount and network risks. Add one test that proves the runtime is in effect.

```ts
test('agents run on the configured runtime', { skip: !process.env.CTA_TEST_RUNTIME }, async () => {
  plan = P(); calls = [bash('uname -r')];
  const r = await run();
  assert.equal(r.code, 200, JSON.stringify(r));
  assert.notEqual(r.answer.trim(), dk('info', '-f', '{{.KernelVersion}}')); // gVisor and Kata both report their own kernel
});
```

For startup, `scripts/startup.sh` times twenty `docker run --rm --runtime <r> <base> true` runs each for runc, runsc and kata, and prints the median.

### Open questions

These points are unverified. I found no source on Kata with Docker's `--internal` networks and `gateway_mode_ipv4=isolated`. I found none on whether virtio-fs keeps host owners for `--user`, or on Kata with `volume-subpath` volumes. I also could not confirm how Kata applies `--memory 2g` and `--pids-limit` inside the guest. The test run answers all four.

### Rough effort

Installing, running the suite, fixing what breaks and writing the README take one to two days, assuming no Docker networking surprises.
