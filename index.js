import { appendFileSync } from 'fs';
import { z } from 'zod';
import { decodeJwt } from 'jose';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createPrivateKey, sign } from 'crypto';

var slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
var target = z.string().max(191).regex(/^[a-z0-9][a-z0-9-]{0,62}(\/[a-z0-9][a-z0-9-]{0,62}){2}$/).describe("project/environment/service");
z.string().max(191).regex(/^(\*|[a-z0-9][a-z0-9-]{0,62}\/\*|[a-z0-9][a-z0-9-]{0,62}\/[a-z0-9][a-z0-9-]{0,62}\/(\*|[a-z0-9][a-z0-9-]{0,62}))$/).describe("project/environment/service, project/environment/*, project/* or *");
var id = z.string().regex(/^[a-z0-9]{20,64}$/);
var digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
var repo = z.string().max(255).regex(/^[a-z0-9][a-z0-9.:-]*(?:\/[a-z0-9][a-z0-9._-]*)+$/);
var version = z.string().min(1).max(128);
var manifest = z.strictObject({
  service: target,
  host: slug,
  repository: repo,
  digest,
  config: version,
  commit: z.string().regex(/^[a-f0-9]{40,64}$/),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/)
});
function signedBytes(origin, m) {
  return new TextEncoder().encode(JSON.stringify(["deploy/v1", origin, m.host, m.service, m.repository, m.digest, m.commit, m.config]));
}
var steps = [
  "queued",
  "pulling",
  "starting",
  "checking",
  "switching",
  "succeeded",
  "failed"
];
var health = z.enum(["healthy", "unhealthy", "unknown", "stopped"]);
var summary = z.strictObject({
  service: target,
  host: slug,
  health,
  commit: z.string().nullable(),
  progress: z.enum(steps).nullable(),
  stale: z.boolean(),
  observedAt: z.number(),
  revision: z.number(),
  active: id.nullable(),
  desired: id.nullable(),
  running: id.nullable(),
  updatedAt: z.number()
});
var job = z.strictObject({
  job: id,
  service: target,
  release: id,
  action: z.enum(["deploy", "rollback"]),
  step: z.enum(steps),
  active: id.nullable(),
  reason: z.string().nullable(),
  recovery: z.enum(["unchanged", "restored", "unknown"]).nullable(),
  actor: z.string(),
  createdAt: z.number(),
  updatedAt: z.number()
});
z.string().regex(/^[A-Za-z0-9._-]{8,100}$/);
z.int().min(0);
z.enum(["running", "stopped", "partial", "missing"]);
var buildStatus = z.enum(["queued", "running", "succeeded", "failed", "cancelled"]);
z.strictObject({ service: target });
function deployOrigin(raw) {
  const url = new URL(z.string().parse(raw));
  if (url.origin !== raw || url.protocol !== "https:" && url.hostname !== "127.0.0.1")
    throw Error("Use an HTTPS origin");
  return raw;
}
var ciSystem = () => z.enum(["github", "gitlab", "bitbucket", "forgejo", "gitea"]).parse(process.env.DEPLOY_CI ?? "github");
async function actionsToken(audience, provider = "github") {
  const url = new URL(z.url().parse(process.env.ACTIONS_ID_TOKEN_REQUEST_URL));
  if (!process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)
    throw Error("Missing Actions token");
  if (provider === "github" && url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))
    throw Error("Invalid token endpoint");
  url.searchParams.set("audience", audience);
  const result = await fetch(url, {
    headers: { Authorization: "Bearer " + process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
    redirect: "error",
    signal: AbortSignal.timeout(15000)
  });
  if (!result.ok)
    throw Error("OIDC token request failed");
  return z.object({ value: z.string().regex(/^\S+$/) }).parse(await result.json()).value;
}
async function bearer(origin) {
  if (process.env.DEPLOY_TOKEN)
    return process.env.DEPLOY_TOKEN;
  const ci = ciSystem();
  if (ci === "github" || ci === "forgejo")
    return ci + ":" + await actionsToken(origin + "/mcp", ci);
  if (ci === "gitlab")
    return "gitlab:" + z.string().min(1).parse(process.env.DEPLOY_ID_TOKEN);
  if (ci === "bitbucket")
    return "bitbucket:" + z.string().min(1).parse(process.env.BITBUCKET_STEP_OIDC_TOKEN);
  throw Error("Gitea needs DEPLOY_TOKEN");
}
function bearerSource(origin) {
  let cached;
  let pending;
  return async () => {
    if (cached && Date.now() < cached.until)
      return cached.token;
    if (!pending)
      pending = bearer(origin).then((token) => {
        const prefix = token.match(/^(github|forgejo):/)?.[0];
        const expiry = prefix ? z.number().parse(decodeJwt(token.slice(prefix.length)).exp) * 1000 : Infinity;
        cached = { token, until: expiry - 60000 };
        return token;
      }).finally(() => {
        pending = undefined;
      });
    return pending;
  };
}
z.string().regex(/^[A-Z][A-Z0-9_]{0,99}$/, "Use UPPER_SNAKE_CASE").refine((n) => !/^(GITHUB_|ACTIONS_|RUNNER_|GITEA_|FORGEJO_)/.test(n), { message: "Reserved prefix" });
function pullRequest(ref) {
  const n = ref.match(/^refs\/pull\/([1-9][0-9]{0,8})\/merge$/)?.[1];
  return n ? Number(n) : undefined;
}
var pending = z.object({ status: z.literal("in_progress"), ticket: z.string() });
async function connect(origin, bearer) {
  const client = new Client({ name: "deploy-cli", version: "1.0.0" });
  const url = new URL("/mcp", origin);
  if (process.env.DEPLOY_WORKSPACE)
    url.searchParams.set("workspace", process.env.DEPLOY_WORKSPACE);
  await client.connect(new StreamableHTTPClientTransport(url, {
    authProvider: { token: typeof bearer === "string" ? async () => bearer : bearer },
    requestInit: { redirect: "error" }
  }));
  async function call(name, args, schema) {
    let response = await client.callTool({ name, arguments: args });
    let waited = false;
    while (response.isError) {
      const first = response.content[0];
      const text = first?.type === "text" ? first.text : "";
      const ticket = text.startsWith("{") ? pending.safeParse(JSON.parse(text)).data?.ticket : undefined;
      if (!ticket)
        throw Error(name + " failed " + (/^[a-z_]+$/.test(text) ? text : "unavailable"));
      waited = true;
      response = await client.callTool({ name: "requests.wait", arguments: { ticket } });
    }
    if (waited)
      return schema.parse(z.object({ result: z.unknown() }).parse(response.structuredContent).result);
    return schema.parse(response.structuredContent);
  }
  return { client, call };
}
var text = z.string().min(1);
var httpsUrl = (u) => u.startsWith("https://") ? u : undefined;
function currentRun(env) {
  const ci = ciSystem();
  if (ci === "gitlab")
    return {
      provider: ci,
      repository: text.parse(env.CI_PROJECT_PATH),
      run: text.parse(env.CI_PIPELINE_ID),
      commit: text.parse(env.CI_COMMIT_SHA),
      ref: "refs/heads/" + text.parse(env.CI_COMMIT_BRANCH),
      url: httpsUrl(z.url().parse(env.CI_PIPELINE_URL))
    };
  if (ci === "bitbucket") {
    const repository = text.parse(env.BITBUCKET_REPO_FULL_NAME);
    const run = text.parse(env.BITBUCKET_BUILD_NUMBER);
    return {
      provider: ci,
      repository,
      run,
      commit: text.parse(env.BITBUCKET_COMMIT),
      ref: "refs/heads/" + text.parse(env.BITBUCKET_BRANCH),
      url: "https://bitbucket.org/" + repository + "/pipelines/results/" + run
    };
  }
  const repository = text.parse(env.GITHUB_REPOSITORY);
  const run = text.parse(env.GITHUB_RUN_ID);
  const ref = text.parse(env.GITHUB_REF);
  const page = ci === "github" ? run : text.parse(env.GITHUB_RUN_NUMBER);
  return {
    provider: ci,
    repository,
    run,
    commit: text.parse(env.GITHUB_SHA),
    ref,
    url: httpsUrl(z.url().parse(env.GITHUB_SERVER_URL) + "/" + repository + "/actions/runs/" + page),
    pullRequest: pullRequest(ref)
  };
}
function signingKey(raw) {
  const key = createPrivateKey(raw.replaceAll("\\n", `
`));
  if (key.asymmetricKeyType !== "ed25519")
    throw Error("preflight failed invalid_key");
  return key;
}
function signRelease(origin, key, image) {
  return { ...image, signature: sign(null, signedBytes(origin, image), key).toString("base64url") };
}
function attempt(env) {
  if (env.GITHUB_RUN_ID)
    return env.GITHUB_RUN_ID + "-" + (env.GITHUB_RUN_ATTEMPT ?? "1");
  if (env.CI_JOB_ID)
    return env.CI_JOB_ID;
  if (env.BITBUCKET_BUILD_NUMBER)
    return env.BITBUCKET_BUILD_NUMBER + "-" + (env.BITBUCKET_STEP_RUN_NUMBER ?? "1");
  return crypto.randomUUID();
}
async function start(call, service, { release, revision }, run) {
  const requestId = `${run}-${release}`;
  const args = { service, release, expectedRevision: revision, requestId };
  return (await call("deployments.create", args, z.object({ job: id }))).job;
}
var header = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/);
var verification = z.strictObject({
  url: z.url({ protocol: /^https$/ }),
  commitHeader: header.optional(),
  json: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional()
});
var service2 = z.strictObject({
  service: target,
  repository: repo,
  digest: digest.optional(),
  host: slug.optional(),
  require: z.array(z.enum(["storage", "canary"])).optional(),
  verify: verification.optional()
});
var services = z.array(service2).min(1).max(50).superRefine((items, ctx) => {
  if (!items.length)
    return;
  const scope = items[0].service.split("/").slice(0, 2).join("/") + "/";
  if (items.some((item) => !item.service.startsWith(scope)))
    ctx.addIssue({ code: "custom", message: "Use one project and environment per action" });
  if (new Set(items.map((item) => item.service)).size !== items.length)
    ctx.addIssue({ code: "custom", message: "List each service once" });
});
var image = service2.extend({ digest });
var images2 = services.pipe(z.array(image));
var history = z.object({
  releases: z.array(z.object({ release: id, digest, config: version, commit: manifest.shape.commit }))
});
async function read(work) {
  for (let attempt = 1;; attempt++) {
    try {
      return await work();
    } catch (error) {
      const transient = error instanceof TypeError || error instanceof Error && / failed (unavailable|timeout)$/.test(error.message);
      if (!transient || attempt >= 5)
        throw error;
      await Bun.sleep(2000);
    }
  }
}
async function inspect(call, item, deadline) {
  for (;; ) {
    const state = await read(() => call("services.get", { service: item.service }, summary));
    if (state.service !== item.service || item.host && state.host !== item.host)
      throw Error("preflight failed unexpected_service");
    if (!state.running && !state.stale) {
      const config = await read(() => call("env.list", { service: item.service }, z.object({ version })));
      return { state, config: config.version };
    }
    if (Date.now() >= deadline)
      throw Error("preflight failed busy_or_stale");
    await Bun.sleep(3000);
  }
}
async function deployment(call, item, release, jobId) {
  const result = await read(() => call("deployments.get", { job: jobId }, job));
  if (result.job !== jobId || result.service !== item.service || result.release !== release)
    throw Error("deployment failed unexpected_job");
  if (result.step === "failed")
    throw Error("deployment failed " + (result.reason ?? "unknown"));
  if (result.step === "succeeded" && result.active !== release)
    throw Error("deployment failed unexpected_release");
  return result;
}
async function running(call, item, release, expectedDigest, expectedJob) {
  const verification = await read(() => call("verification.check", { service: item.service }, z.object({
    ok: z.boolean(),
    release: id.nullable(),
    image: z.string().nullable(),
    running: z.int().nonnegative(),
    total: z.int().nonnegative(),
    storage: z.string().optional(),
    canary: z.string().optional()
  })));
  if (!verification.ok || !verification.release)
    throw Error("verification failed workload_checks");
  if (item.require?.includes("storage") && verification.storage !== "verified")
    throw Error("verification failed storage_unverified");
  if (item.require?.includes("canary") && verification.canary !== "healthy")
    throw Error("verification failed canary_unhealthy");
  if (verification.image !== item.repository + "@" + expectedDigest || !verification.running || verification.running !== verification.total || expectedJob && verification.release !== expectedJob)
    throw Error("verification failed unexpected_workload");
  const result = await deployment(call, item, release, verification.release);
  if (result.step !== "succeeded")
    throw Error("verification failed incomplete_job");
  return verification.release;
}
async function route(item, jobId, commit, request = fetch) {
  if (!item.verify)
    return;
  const { url, commitHeader, json } = item.verify;
  const response = await request(url, {
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(15000)
  });
  try {
    if (!response.ok || response.headers.get("x-deploy-release") !== jobId || commitHeader && response.headers.get(commitHeader) !== commit)
      throw Error("verification failed unexpected_route");
    if (json) {
      const body = z.record(z.string(), z.unknown()).parse(await response.json());
      if (Object.entries(json).some(([key, value]) => body[key] !== value))
        throw Error("verification failed unhealthy_route");
    }
  } finally {
    if (!response.bodyUsed)
      await response.body?.cancel();
  }
}
async function verifyRoute(item, jobId, commit) {
  for (let attempt = 1;; attempt++) {
    try {
      await route(item, jobId, commit);
      return;
    } catch (error) {
      if (attempt >= 5)
        throw error;
      await Bun.sleep(2000);
    }
  }
}
async function active(call, item, state) {
  if (!state.state.active || state.state.health !== "healthy")
    throw Error("preflight failed no_healthy_release");
  const releases = await read(() => call("releases.list", { service: item.service }, history));
  const current = releases.releases.find((release) => release.release === state.state.active);
  if (!current)
    throw Error("preflight failed missing_release");
  const jobId = await running(call, item, current.release, current.digest);
  await verifyRoute(item, jobId, current.commit);
  return current;
}
async function preflight(call, items, timeout) {
  for (const item of items)
    await active(call, item, await inspect(call, item, Date.now() + timeout));
}
async function release(call, options) {
  const results = [];
  for (const item of options.images)
    await inspect(call, item, Date.now() + options.timeout);
  for (const item of options.images) {
    const deadline = Date.now() + options.timeout;
    const state = await inspect(call, item, deadline);
    if (state.state.active && state.state.health === "healthy") {
      const releases = await read(() => call("releases.list", { service: item.service }, history));
      const current = releases.releases.find((release) => release.release === state.state.active && release.digest === item.digest && release.config === state.config);
      if (current) {
        const jobId = await running(call, item, current.release, item.digest);
        await verifyRoute(item, jobId, current.commit);
        results.push({ service: item.service, release: current.release, job: jobId, skipped: true });
        continue;
      }
    }
    const meta = manifest.omit({ signature: true }).parse({
      service: item.service,
      repository: item.repository,
      digest: item.digest,
      host: state.state.host,
      config: state.config,
      commit: options.commit
    });
    const published = await call("releases.publish", signRelease(options.origin, options.key, meta), z.object({ release: id }));
    const jobId = await start(call, item.service, { release: published.release, revision: state.state.revision }, options.run);
    console.log(item.service + " deploying " + jobId);
    for (;; ) {
      const result = await deployment(call, item, published.release, jobId);
      if (result.step === "succeeded")
        break;
      if (Date.now() >= deadline)
        throw Error("deployment failed timeout");
      await Bun.sleep(3000);
    }
    await running(call, item, published.release, item.digest, jobId);
    await verifyRoute(item, jobId, options.commit);
    results.push({ service: item.service, release: published.release, job: jobId, skipped: false });
  }
  return results;
}
async function main() {
  const origin = deployOrigin(process.env.DEPLOY_ACTION_ORIGIN);
  slug.parse(process.env.DEPLOY_WORKSPACE);
  const mode = z.enum(["release", "preflight", "report"]).parse(process.env.DEPLOY_ACTION_MODE ?? "release");
  const items = services.parse(JSON.parse(z.string().parse(process.env.DEPLOY_ACTION_SERVICES)));
  const commit = manifest.shape.commit.parse(process.env.DEPLOY_ACTION_COMMIT);
  const timeout = z.coerce.number().int().min(30).max(21600).parse(process.env.DEPLOY_ACTION_TIMEOUT ?? "2100") * 1000;
  const selected = mode === "release" ? images2.parse(items) : undefined;
  const key = mode === "report" ? undefined : signingKey(z.string().min(1).parse(process.env.RELEASE_PRIVATE_KEY));
  const status = mode === "report" ? buildStatus.parse(process.env.DEPLOY_ACTION_STATUS) : undefined;
  const { client, call } = await connect(origin, bearerSource(origin));
  async function report(status) {
    try {
      const run = { ...currentRun(process.env), commit };
      for (const { service } of items) {
        try {
          await call("builds.report", { service, ...run, status }, z.object({ run: z.string(), status: buildStatus }));
        } catch {
          console.log("::warning::Build status not reported for " + service);
        }
      }
    } catch {
      console.log("::warning::Build status not reported: missing CI run identity");
    }
  }
  try {
    if (status) {
      await report(status);
      return;
    }
    if (mode === "release")
      await report("running");
    try {
      const { tools } = await client.listTools();
      for (const name of ["releases.publish", "deployments.create"])
        if (!tools.some((tool) => tool.name === name))
          throw Error("preflight failed missing_write");
      if (mode === "preflight") {
        await preflight(call, items, timeout);
        console.log("Preflight verified " + items.length + " services");
        return;
      }
      if (!selected || !key)
        throw Error("preflight failed missing_images");
      const results = await release(call, {
        origin,
        key,
        images: selected,
        commit,
        run: "ci-" + attempt(process.env),
        timeout
      });
      const encoded = JSON.stringify(results);
      if (process.env.GITHUB_OUTPUT)
        appendFileSync(process.env.GITHUB_OUTPUT, "releases=" + encoded + `
`);
      console.log(encoded);
      await report("succeeded");
    } catch (error) {
      if (mode === "release")
        await report("failed");
      throw error;
    }
  } finally {
    await client.close();
  }
}
if (import.meta.main)
  main().catch((error) => {
    console.error(error instanceof Error && /^[a-z.]+ failed [a-z_]+$/.test(error.message) ? error.message : "Release failed. Check the service list, CI grant, host, digests and signing key.");
    process.exitCode = 1;
  });
