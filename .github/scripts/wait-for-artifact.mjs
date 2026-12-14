#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalConsole:off

const token = process.env.GITHUB_TOKEN;
const apiUrl = process.env.GITHUB_API_URL || "https://api.github.com";
const repository = process.env.GITHUB_REPOSITORY;
const runId = process.env.GITHUB_RUN_ID;
const runAttempt = process.env.GITHUB_RUN_ATTEMPT || "1";
const artifactName = process.argv[2];
const producerJobName = process.argv[3];
const pollIntervalMs = 3_000;
const timeoutMs = 20 * 60_000;

if (!token || !repository || !runId || !artifactName || !producerJobName) {
  console.error(
    "Usage: GITHUB_TOKEN=... GITHUB_REPOSITORY=... GITHUB_RUN_ID=... node .github/scripts/wait-for-artifact.mjs <artifact-name> <producer-job-name>",
  );
  process.exit(1);
}

const headers = {
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
};
const runBase = `${apiUrl}/repos/${repository}/actions/runs/${runId}`;

async function fetchJson(url) {
  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new Error(`GitHub API ${response.status} for ${url}`);
  }
  return response.json();
}

async function hasArtifact() {
  const data = await fetchJson(
    `${runBase}/artifacts?name=${encodeURIComponent(artifactName)}&per_page=10`,
  );
  return Array.isArray(data.artifacts) && data.artifacts.some((a) => !a.expired);
}

async function producerJob() {
  const data = await fetchJson(`${runBase}/attempts/${runAttempt}/jobs?per_page=100`);
  return data.jobs?.find((job) => job.name === producerJobName);
}

const startedAt = Date.now();
while (Date.now() - startedAt < timeoutMs) {
  try {
    if (await hasArtifact()) {
      console.log(
        `Artifact ${artifactName} is ready after ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`,
      );
      process.exit(0);
    }
    const job = await producerJob();
    if (job?.conclusion) {
      if (await hasArtifact()) {
        console.log(`Artifact ${artifactName} is ready.`);
        process.exit(0);
      }
      console.error(
        `Job "${producerJobName}" ended (${job.conclusion}) without uploading ${artifactName}.`,
      );
      process.exit(1);
    }
  } catch (error) {
    console.warn(`Transient check error while waiting for ${artifactName}: ${error.message}`);
  }
  await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
}

console.error(`Timed out waiting for artifact ${artifactName} from "${producerJobName}".`);
process.exit(1);
