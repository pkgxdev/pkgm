#!/bin/sh
//usr/bin/env true; unset SUDO_HOME; if [ "$(id -u)" = 0 ] && [ -n "$SUDO_USER" ]; then HOME=~root; export HOME; umask 022; unset PKGX_DIR PKGX_PANTRY_DIR XDG_CACHE_HOME XDG_CONFIG_HOME XDG_DATA_HOME DENO_DIR; fi; exec pkgx --quiet deno^2.1 run --ext=ts --allow-sys=uid --allow-run --allow-env --allow-read --allow-write --allow-ffi --allow-net=dist.pkgx.dev "$0" "$@"

// under `sudo` everything runs with root’s own home: files are hardlinked from
// the pkgx cache into /usr/local, so the cache must belong to root
import {
  hooks,
  Installation,
  Path,
  plumbing,
  SemVer,
  semver,
  utils,
} from "https://deno.land/x/libpkgx@v0.21.0/mod.ts";
import { dirname, join } from "jsr:@std/path@^1";
import { ensureDir, existsSync, walk } from "jsr:@std/fs@^1";
import { parseArgs } from "jsr:@std/cli@^1";
const { hydrate } = plumbing;

function standardPath() {
  let path = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

  // for pkgx installed via homebrew
  let homebrewPrefix = "";
  switch (Deno.build.os) {
    case "darwin":
      homebrewPrefix = "/opt/homebrew"; // /usr/local is already in the path
      break;
    case "linux":
      homebrewPrefix = `/home/linuxbrew/.linuxbrew:${
        Deno.env.get(
          "HOME",
        )
      }/.linuxbrew`;
      break;
  }
  if (homebrewPrefix) {
    homebrewPrefix = Deno.env.get("HOMEBREW_PREFIX") ?? homebrewPrefix;
    path = `${homebrewPrefix}/bin:${path}`;
  }

  return path;
}

const parsedArgs = parseArgs(Deno.args, {
  alias: {
    v: "version",
    h: "help",
    p: "pin",
    f: "force",
  },
  boolean: ["help", "version", "pin", "force"],
});

if (parsedArgs.help || parsedArgs._[0] == "help") {
  const { code } = await new Deno.Command("pkgx", {
    args: [
      "glow",
      "https://raw.githubusercontent.com/pkgxdev/pkgm/refs/heads/main/README.md",
    ],
  }).spawn().status;
  Deno.exit(code);
} else if (parsedArgs.version) {
  console.log("pkgm 0.0.0+dev");
} else {
  const args = parsedArgs._.map((x) => `${x}`).slice(1);

  switch (parsedArgs._[0]) {
    case "install":
    case "i":
      {
        const rv = await install(args, install_prefix().string);
        console.log(rv.join("\n"));
      }
      break;
    case "local-install":
    case "li":
      if (install_prefix().string != "/usr/local") {
        await install(args, Path.home().join(".local").string);
      } else {
        console.error("deprecated: use `pkgm install` without `sudo` instead");
      }
      break;
    case "stub":
    case "shim":
      // equivalent to `pkgx^1 install`
      // shims often work just fine, but sometimes don’t.
      // when they don’t it is usually because the consuming tool makes assumptions about
      // where files for the package in question reside.
      await shim(args, install_prefix().string);
      break;
    case "uninstall":
    case "rm":
      {
        let all_success = true;
        for (const arg of args) {
          if (!(await uninstall(arg))) {
            all_success = false;
          }
        }
        Deno.exit(all_success ? 0 : 1);
      }
      break;
    case "list":
    case "ls":
      for await (const path of ls()) {
        console.log(path);
      }
      break;
    case "up":
    case "update":
    case "upgrade":
      await update(args);
      break;

    case "pin":
      console.error("%cU EARLY! soz, not implemented", "color:red");
      Deno.exit(1);
      break;
    case "outdated":
      await outdated();
      break;
    default:
      if (Deno.args.length === 0) {
        console.error("https://github.com/pkgxdev/pkgm");
      } else {
        console.error("invalid usage");
      }
      Deno.exit(2);
  }
}

async function install(args: string[], basePath: string) {
  if (args.length === 0) {
    console.error("no packages specified");
    Deno.exit(1);
  }

  const pkgx = get_pkgx();

  const [json] = await query_pkgx(pkgx, args);
  const pkg_prefixes = json.pkgs.map(
    (x) => `${x.pkg.project}/v${x.pkg.version}`,
  );

  // get the pkgx_dir this way as it is a) more reliable and b) the only way if
  // we are running as sudo on linux since it doesn’t give us a good way to get
  // the home directory of the pre-sudo user
  const pkgx_dir = (() => {
    const { path, pkg } = json.pkgs[0]!;
    const remove = pkg.project + "/v" + pkg.version;
    return path.string.slice(0, -remove.length - 1);
  })();

  const runtime_env = expand_runtime_env(json, basePath);

  const dst = basePath;
  for (const pkg_prefix of pkg_prefixes) {
    // create ${dst}/pkgs/${prefix}
    await mirror_directory(join(dst, "pkgs"), pkgx_dir, pkg_prefix);
    // symlink ${dst}/pkgs/${prefix} to ${dst}
    if (!pkg_prefix.startsWith("pkgx.sh/v")) {
      // ^^ don’t overwrite ourselves
      // ^^ * https://github.com/pkgxdev/pkgm/issues/14
      // ^^ * https://github.com/pkgxdev/pkgm/issues/17
      await symlink(join(dst, "pkgs", pkg_prefix), dst);
    }
    // create v1, etc. symlinks
    await create_v_symlinks(join(dst, "pkgs", pkg_prefix));
  }

  const rv = [];

  for (const [project, env] of Object.entries(runtime_env)) {
    if (project == "pkgx.sh") continue;

    const pkg_prefix = pkg_prefixes.find((x) => x.startsWith(project))!;

    if (!pkg_prefix) continue; //FIXME wtf?

    for (const bin of ["bin", "sbin"]) {
      const bin_prefix = join(`${dst}/pkgs`, pkg_prefix, bin);

      if (!existsSync(bin_prefix)) continue;

      for await (const entry of Deno.readDir(bin_prefix)) {
        // on linux a bare link (`python3 -> python3.15`) runs without the env,
        // so it can't load its libraries. not on macos, where a script can't be
        // a `#!` interpreter
        const linked = Deno.build.os == "linux" && entry.isSymlink &&
          existsSync(join(bin_prefix, entry.name), { isFile: true });
        if (!entry.isFile && !linked) continue;

        const to_stub = join(dst, bin, entry.name);

        let sh = `#!/bin/sh\n`;
        for (const [key, value] of Object.entries(env)) {
          sh += `export ${key}="${value}"\n`;
        }

        sh += "\n";
        //TODO should be specific with the project
        sh += dev_stub_text(to_stub, bin_prefix, entry.name);

        await Deno.remove(to_stub); //FIXME inefficient to symlink for no reason
        await Deno.writeTextFile(to_stub, sh.trim() + "\n");
        await Deno.chmod(to_stub, 0o755);

        rv.push(to_stub);
      }
    }
  }

  if (
    !Deno.env
      .get("PATH")
      ?.split(":")
      ?.includes(new Path(basePath).join("bin").string)
  ) {
    console.error(
      "%c! warning:",
      "color:yellow",
      `${new Path(basePath).join("bin")} not in $PATH`,
    );
  }

  return rv;
}

async function shim(args: string[], basePath: string) {
  const pkgx = get_pkgx();

  await ensureDir(join(basePath, "bin"));

  const json = (await query_pkgx(pkgx, args))[0];

  const args_pkgs: Record<string, semver.Range> = {};
  const projects_we_care_about: string[] = [];
  for (const arg of args) {
    const pkgs = await hooks.usePantry().find(arg);
    if (pkgs.length == 0) throw new Error(`no such pkg: ${arg}`);
    if (pkgs.length > 1) throw new Error(`ambiguous pkg: ${arg}`);
    args_pkgs[pkgs[0].project] = utils.pkg.parse(arg).constraint;
    projects_we_care_about.push(pkgs[0].project);
    const companions = await hooks.usePantry().project(pkgs[0]).companions();
    projects_we_care_about.push(...companions.map((x) => x.project));
  }

  for (const pkg of json.pkgs) {
    if (!projects_we_care_about.includes(pkg.pkg.project)) continue;

    for (const bin of ["bin", "sbin"]) {
      const bin_prefix = pkg.path.join(bin);
      if (!bin_prefix.exists()) continue;
      for await (const entry of Deno.readDir(bin_prefix.string)) {
        if (!entry.isFile && !entry.isSymlink) continue;
        const name = entry.name;
        const quick_shim = Deno.build.os == "darwin" &&
          pkgx == "/usr/local/bin/pkgx";
        const interpreter = quick_shim
          ? "/usr/local/bin/pkgx"
          : "/usr/bin/env -S pkgx";

        const range = args_pkgs[pkg.pkg.project];
        const arg = `${pkg.pkg.project}${`${range}` == "*" ? "" : `${range}`}`;

        const shim = `#!${interpreter} --shebang --quiet +${arg} -- ${name}`;

        if (existsSync(join(basePath, "bin", name))) {
          await Deno.remove(join(basePath, "bin", name));
        }

        // without the newline zsh on macOS fails to invoke the interpreter with a bad interpreter error
        await Deno.writeTextFile(join(basePath, "bin", name), shim + "\n", {
          mode: 0o755,
        });

        console.error(join(basePath, "bin", name));
      }
    }
  }
}

interface JsonResponse {
  runtime_env: Record<string, Record<string, string>>;
  pkgs: Installation[];
  env: Record<string, Record<string, string>>;
  pkg: Installation;
}

async function query_pkgx(
  pkgx: string,
  args: string[],
): Promise<[JsonResponse, Record<string, string>]> {
  args = args.map((x) => `+${x}`);

  const env: Record<string, string> = {
    PATH: standardPath(),
  };
  const set = (key: string) => {
    const x = Deno.env.get(key);
    if (x) env[key] = x;
  };
  set("HOME");
  set("PKGX_DIR");
  set("PKGX_PANTRY_DIR");
  set("PKGX_DIST_URL");
  set("XDG_DATA_HOME");
  set("HTTP_PROXY");
  set("HTTPS_PROXY");
  set("NO_PROXY");
  set("http_proxy");
  set("https_proxy");
  set("no_proxy");

  const proc = new Deno.Command(pkgx, {
    args: [...args, "--json=v1"],
    stdout: "piped",
    env,
    clearEnv: true,
  }).spawn();

  // read while waiting: past a pipe buffer `pkgx` blocks until we do
  const out = await proc.output();

  if (!out.success) {
    Deno.exit(out.code);
  }

  const json = JSON.parse(new TextDecoder().decode(out.stdout));

  const pkgs = (
    json.pkgs as { path: string; project: string; version: string }[]
  ).map((x) => {
    return {
      path: new Path(x.path),
      pkg: { project: x.project, version: new SemVer(x.version) },
    };
  });
  const pkg = pkgs.find((x) => `+${x.pkg.project}` == args[0])!;
  return [
    {
      pkg,
      pkgs,
      env: json.env,
      runtime_env: json.runtime_env,
    },
    env,
  ];
}

async function mirror_directory(dst: string, src: string, prefix: string) {
  let warned_copy_fallback = false;
  await processEntry(join(src, prefix), join(dst, prefix));

  async function processEntry(sourcePath: string, targetPath: string) {
    const fileInfo = await Deno.lstat(sourcePath);

    if (fileInfo.isDirectory) {
      // Create the target directory
      await ensureDir(targetPath);

      // Recursively process the contents of the directory
      for await (const entry of Deno.readDir(sourcePath)) {
        const entrySourcePath = join(sourcePath, entry.name);
        const entryTargetPath = join(targetPath, entry.name);
        await processEntry(entrySourcePath, entryTargetPath);
      }
    } else if (fileInfo.isFile) {
      // Remove the target file if it exists
      if (existsSync(targetPath)) {
        await Deno.remove(targetPath);
      }
      try {
        await Deno.link(sourcePath, targetPath);
      } catch {
        if (!warned_copy_fallback) {
          console.warn(
            "%c! hardlinking failed (possibly cross-device?), falling back to file copy",
            "color:yellow",
          );
          warned_copy_fallback = true;
        }
        await Deno.copyFile(sourcePath, targetPath);
      }
      // some bottles ship files only their owner can read, and under `sudo`
      // that owner is root
      if (dst.startsWith("/usr/local/")) {
        const mode = fileInfo.mode! & 0o7777;
        const readable = mode | 0o444 | (mode & 0o100 ? 0o111 : 0);
        if (readable != mode) await Deno.chmod(targetPath, readable);
      }
    } else if (fileInfo.isSymlink) {
      // Recreate symlink in the target directory
      const linkTarget = await Deno.readLink(sourcePath);
      symlink_with_overwrite(linkTarget, targetPath);
    } else {
      throw new Error(`unsupported file type at: ${sourcePath}`);
    }
  }
}

async function symlink(src: string, dst: string) {
  for (
    const base of [
      "bin",
      "sbin",
      "share",
      "lib",
      "libexec",
      "var",
      "etc",
      "ssl", // FIXME for ca-certs
    ]
  ) {
    const foo = join(src, base);
    if (existsSync(foo)) {
      await processEntry(foo, join(dst, base));
    }
  }

  async function processEntry(sourcePath: string, targetPath: string) {
    const fileInfo = await Deno.lstat(sourcePath);

    if (fileInfo.isDirectory) {
      // Create the target directory
      await ensureDir(targetPath);

      // Recursively process the contents of the directory
      for await (const entry of Deno.readDir(sourcePath)) {
        const entrySourcePath = join(sourcePath, entry.name);
        const entryTargetPath = join(targetPath, entry.name);
        await processEntry(entrySourcePath, entryTargetPath);
      }
    } else {
      // resinstall
      if (existsSync(targetPath)) {
        await Deno.remove(targetPath);
      }
      symlink_with_overwrite(sourcePath, targetPath);
    }
  }
}

//FIXME we only do major as that's typically all pkgs need, but like we should do better
async function create_v_symlinks(prefix: string) {
  const shelf = dirname(prefix);

  const versions = [];
  for await (const { name, isDirectory, isSymlink } of Deno.readDir(shelf)) {
    if (isSymlink) continue;
    if (!isDirectory) continue;
    if (name == "var") continue;
    if (!name.startsWith("v")) continue;
    if (/^v\d+$/.test(name)) continue; // pcre.org/v2
    const version = semver.parse(name);
    if (version) {
      versions.push(version);
    }
  }

  // collect an Record of versions per major version
  const major_versions: Record<number, SemVer> = {};
  for (const version of versions) {
    if (
      major_versions[version.major] === undefined ||
      version.gt(major_versions[version.major])
    ) {
      major_versions[version.major] = version;
    }
  }

  for (const [key, semver] of Object.entries(major_versions)) {
    symlink_with_overwrite(`v${semver}`, join(shelf, `v${key}`));
  }
}

function expand_runtime_env(json: JsonResponse, basePath: string) {
  const { runtime_env, pkgs } = json;

  //FIXME this combines all runtime env which is strictly overkill
  // for transitive deps that may not need it

  const expanded: Record<string, Set<string>> = {};
  for (const [_project, env] of Object.entries(runtime_env)) {
    for (const [key, value] of Object.entries(env)) {
      const pkg = pkgs.find((x) => x.pkg.project == _project)!.pkg;
      const mm = hooks.useMoustaches().tokenize.all(pkg, json.pkgs);
      // `{{prefix}}` expands to the pkgx cache; point at the installed copy
      const new_value = hooks.useMoustaches().apply(value, mm)
        .replaceAll(hooks.useConfig().prefix.string, `${basePath}/pkgs`);
      expanded[key] ??= new Set<string>();
      expanded[key].add(new_value);
    }
  }

  // fix https://github.com/pkgxdev/pkgm/pull/30#issuecomment-2678957666
  if (Deno.build.os == "linux") {
    expanded["LD_LIBRARY_PATH"] ??= new Set<string>();
    expanded["LD_LIBRARY_PATH"].add(`${basePath}/lib`);
  }

  const rv: Record<string, string> = {};
  for (const [key, set] of Object.entries(expanded)) {
    rv[key] = [...set].join(":");
  }

  // DUMB but easiest way to fix a bug
  const rv2: Record<string, Record<string, string>> = {};
  for (
    const {
      pkg: { project },
    } of json.pkgs
  ) {
    rv2[project] = rv;
  }

  return rv2;
}

function symlink_with_overwrite(src: string, dst: string) {
  try {
    const stat = Deno.lstatSync(dst);
    if (stat.isSymlink) {
      Deno.removeSync(dst);
    } else if (parsedArgs.force) {
      Deno.removeSync(dst);
    } else {
      throw new Error(
        `refusing to overwrite non-symlink at: ${dst} (use --force to override)`,
      );
    }
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  Deno.symlinkSync(src, dst);
}

function get_pkgx() {
  for (const path of Deno.env.get("PATH")!.split(":")) {
    const pkgx = join(path, "pkgx");
    if (existsSync(pkgx)) {
      const out = new Deno.Command(pkgx, { args: ["--version"] }).outputSync();
      if (!new_enough(out.stdout)) Deno.exit(1);
      return pkgx;
    }
  }
  throw new Error("no `pkgx` found in `$PATH`");
}

async function* ls() {
  for (
    const path of [
      new Path("/usr/local/pkgs"),
      Path.home().join(".local/pkgs"),
    ]
  ) {
    if (!path.isDirectory()) continue;
    const dirs = [path];
    let dir: Path | undefined;
    while ((dir = dirs.pop()) != undefined) {
      for await (const [path, { name, isDirectory, isSymlink }] of dir.ls()) {
        if (!isDirectory || isSymlink) continue;
        if (/^v\d+\./.test(name)) {
          yield path;
        } else {
          dirs.push(path);
        }
      }
    }
  }
}

async function uninstall(arg: string) {
  let found: { project: string } | undefined;
  try {
    found = (await hooks.usePantry().find(arg))?.[0];
  } catch {
    console.error(
      "%c pantry not found, trying to find package another way",
      "color:blue",
    );
  }
  if (!found) {
    found = await plumbing.which(arg);
  }
  if (!found) {
    console.error(`no such pkg: ${arg}`);
    return false;
  }

  const set = new Set<string>();
  const files: Path[] = [];
  let dirs: Path[] = [];
  const pkg_dirs: Path[] = [];
  const root = install_prefix();
  const dir = root.join("pkgs", found.project);
  if (!dir.isDirectory()) {
    console.error(`not installed: ${dir}`);
    if (
      root.string == "/usr/local" &&
      Path.home().join(".local/pkgs", found.project).isDirectory()
    ) {
      console.error(
        `%c! rerun without \`sudo\` to uninstall ~/.local/pkgs/${found.project}`,
        "color:yellow",
      );
    } else if (new Path("/usr/local/pkgs").join(found.project).isDirectory()) {
      console.error(
        `%c! rerun as \`sudo\` to uninstall /usr/local/pkgs/${found.project}`,
        "color:yellow",
      );
    }
    return false;
  }

  console.error("%cuninstalling", "color:red", dir);

  pkg_dirs.push(dir);
  for await (const [pkgdir, { isDirectory }] of dir.ls()) {
    if (!isDirectory) continue;
    for await (const { path, isDirectory } of walk(pkgdir.string)) {
      const leaf = new Path(path).relative({ to: pkgdir });
      const resolved_path = root.join(leaf);
      if (set.has(resolved_path.string)) continue;
      if (!resolved_path.exists()) continue;
      set.add(resolved_path.string);
      if (isDirectory) {
        dirs.push(resolved_path);
      } else {
        files.push(resolved_path);
      }
    }
  }

  // we need to delete this in a heirachical fashion or they don’t delete
  dirs = dirs.sort().reverse();

  if (files.length == 0) {
    console.error("unexpectedly not installed");
    Deno.exit(1);
  }
  for (const path of files) {
    if (!path.isDirectory()) {
      Deno.removeSync(path.string);
    }
  }
  for (const path of dirs) {
    if (path.isDirectory()) {
      try {
        Deno.removeSync(path.string);
      } catch {
        // some dirs will not be removable
      }
    }
  }
  for (const path of pkg_dirs) {
    Deno.removeSync(path.string, { recursive: true });
  }

  return true;
}

function writable(path: string) {
  try {
    //FIXME this is pretty gross
    Deno.mkdirSync(join(path, ".writable_test"), { recursive: true });
    Deno.remove(join(path, ".writable_test"));
    return true;
  } catch {
    return false;
  }
}

async function outdated() {
  const pkgs = [
    ...await installed(new Path("/usr/local/pkgs")),
    ...await installed(Path.home().join(".local/pkgs")),
  ];

  for (const { path, pkg, latest } of await newer_versions(pkgs)) {
    console.log(
      pkg.project,
      "is outdated",
      pkg.version,
      "<",
      latest,
      `\x1b[2m${path}\x1b[22m`,
    );
  }
}

interface Command {
  // the symlink’s target, or the stub’s `exec` line
  runs: string;
  stub?: string;
}

// what `bin` and `sbin` run out of `pkgs`
function commands(prefix: Path): Map<Path, Command> {
  const rv = new Map<Path, Command>();
  for (const bin of ["bin", "sbin"]) {
    const dir = prefix.join(bin);
    if (!dir.isDirectory()) continue;
    for (const { name, isFile, isSymlink } of Deno.readDirSync(dir.string)) {
      const path = dir.join(name);
      let cmd: Command;
      if (isSymlink) {
        cmd = { runs: Deno.readLinkSync(path.string) };
        // our stubs are small, and anything we can’t read isn’t one
      } else if (isFile) {
        const { size, mode } = Deno.statSync(path.string);
        if (size > 65536 || !(mode! & 0o004)) continue;
        const stub = Deno.readTextFileSync(path.string);
        cmd = { runs: stub.trimEnd().split("\n").pop()!, stub };
      } else {
        continue;
      }
      if (cmd.runs.includes(`${prefix.join("pkgs")}/`)) rv.set(path, cmd);
    }
  }
  return rv;
}

function runs(cmd: Command, pkg: Installation) {
  return cmd.runs.includes(`${pkg.path}/`);
}

// an older version kept beside a newer compatible one is not outdated, unless
// it is what a command the newer one also ships still runs
async function installed(root: Path) {
  const all: Installation[] = [];
  for await (const pkg of walk_pkgs(root)) all.push(pkg);
  return current(all, root.parent());
}

function current(all: Installation[], prefix: Path) {
  const linked = commands(prefix);

  return all.filter((old) => {
    const range = new semver.Range(`^${old.pkg.version}`);
    const newer = all.filter((x) =>
      x.pkg.project == old.pkg.project && x.pkg.version.gt(old.pkg.version) &&
      range.satisfies(x.pkg.version)
    );
    return newer.length == 0 ||
      [...linked].some(([path, cmd]) =>
        runs(cmd, old) &&
        newer.some((x) => x.path.join(path.relative({ to: prefix })).exists())
      );
  });
}

// the packages with a newer version that their dependents also accept
// a package to update, and the version its name on the command line allows
type Target = Installation & { cap?: semver.Range };

async function newer_versions(
  pkgs: Installation[],
  targets: Target[] = pkgs,
) {
  // one at a time: two majors of a project have no common range
  const limits: Record<string, semver.Range[]> = {};
  for (const { pkg } of pkgs) {
    const { pkgs: graph } = await hydrate([{
      project: pkg.project,
      constraint: new semver.Range(`^${pkg.version}`),
    }]);
    for (const { project, constraint } of graph) {
      (limits[project] ??= []).push(constraint);
    }
  }

  const rv = [];
  for (const { path, pkg, cap } of targets) {
    // a limit the installed version doesn't meet belongs to another major
    const wanted = [
      new semver.Range(`^${pkg.version}`),
      ...(limits[pkg.project] ?? []).filter((c) => c.satisfies(pkg.version)),
      ...(cap ? [cap] : []),
    ];
    const newer = (await hooks.useInventory().get(pkg)).filter((x) =>
      x.gt(pkg.version) && wanted.every((c) => c.satisfies(x))
    );
    if (newer.length) rv.push({ path, pkg, latest: newer.slice(-1)[0] });
  }
  return rv;
}

async function* walk_pkgs(root: Path) {
  const dirs = [root];
  let dir: Path | undefined;
  while ((dir = dirs.pop()) !== undefined) {
    if (!dir.isDirectory()) continue;
    for await (const [path, { name, isSymlink, isDirectory }] of dir.ls()) {
      if (isSymlink || !isDirectory) continue;
      if (semver.parse(name)) {
        const project = path.parent().relative({ to: root });
        const version = new SemVer(path.basename());
        yield { path, pkg: { project, version } };
      } else {
        dirs.push(path);
      }
    }
  }
}

// the installed packages `names` refer to, by project or command name
async function select(names: string[], root: Path) {
  const all: Installation[] = [];
  for await (const pkg of walk_pkgs(root)) all.push(pkg);

  const rv: Target[] = [];
  for (const name of names) {
    const { project, constraint } = utils.pkg.parse(name);
    const projects = (await hooks.usePantry().find(project))
      .map((x) => x.project);
    const matched = all.filter(({ pkg }) =>
      (pkg.project == project || projects.includes(pkg.project)) &&
      constraint.satisfies(pkg.version)
    );
    if (matched.length == 0) {
      console.error(`not installed: ${name}`);
      Deno.exit(1);
    }
    rv.push(
      ...current(matched, root.parent())
        .map((x) => ({ ...x, cap: constraint })),
    );
  }
  return rv;
}

async function update(names: string[]) {
  const prefix = install_prefix();
  const root = prefix.join("pkgs");
  const named = names.length ? await select(names, root) : undefined;

  // limits come from everything, so dependents still hold a named package back
  const all = await installed(root);
  const found = await newer_versions(all, named ?? all);
  if (found.length == 0) return;

  // `install` links whatever it installed last, so what’s in use goes last
  const before = commands(prefix);
  const in_use = (pkg: Installation) =>
    +[...before.values()].some((cmd) => runs(cmd, pkg));
  found.sort((a, b) => in_use(a) - in_use(b) || a.latest.compare(b.latest));

  // one at a time: `pkgx` can’t resolve two majors of a project together
  for (const { pkg, latest } of found) {
    console.log("updating:", root.join(pkg.project).string, "to", `${latest}`);
    await install([`${pkg.project}=${latest}`], prefix.string);
  }

  // put back the commands that ran something we didn’t update
  for (const [path, cmd] of before) {
    if (found.some((x) => runs(cmd, x))) continue;
    // remove first: writing through a symlink would overwrite the package
    Deno.removeSync(path.string);
    if (cmd.stub) {
      Deno.writeTextFileSync(path.string, cmd.stub);
      Deno.chmodSync(path.string, 0o755);
    } else {
      Deno.symlinkSync(cmd.runs, path.string);
    }
  }
}

function install_prefix() {
  // if /usr/local is writable, use that
  if (writable("/usr/local")) {
    return new Path("/usr/local");
  } else {
    return Path.home().join(".local");
  }
}

function new_enough(version_output: Uint8Array): boolean {
  const match = new TextDecoder().decode(version_output)
    .match(/^pkgx (\d+\.\d+\.\d+)/);
  return !!match && new SemVer(match[1]).gte(new SemVer("2.4.0"));
}

function dev_stub_text(selfpath: string, bin_prefix: string, name: string) {
  if (selfpath.startsWith("/usr/local") && selfpath != "/usr/local/bin/dev") {
    return `
dev_check() {
  [ -x /usr/local/bin/dev ] || return 1
  local d="$PWD"
  # from a directory we can't read, $PWD is empty and dirname never reaches /
  case "$d" in /*) ;; *) return 1 ;; esac
  until [ "$d" = / ]; do
    if [ -f "${datadir()}/pkgx/dev/$d/dev.pkgx.activated" ]; then
      echo $d
      return 0
    fi
    d="$(dirname "$d")"
  done
  return 1
}

if d="$(dev_check)"; then
  eval "$(/usr/local/bin/dev "$d" 2>/dev/null)"
  [ "$(command -v ${name} 2>/dev/null)" != "${selfpath}" ] && exec ${name} "$@"
fi

exec ${bin_prefix}/${name} "$@"
`.trim();
  } else {
    return `exec ${bin_prefix}/${name} "$@"`;
  }
}

function datadir() {
  const default_data_home = Deno.build.os == "darwin"
    ? "/Library/Application Support"
    : "/.local/share";
  return `\${XDG_DATA_HOME:-$HOME${default_data_home}}`;
}
