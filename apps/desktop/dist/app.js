const statusRegion = document.querySelector("#snapshot-status");
const rowContainer = document.querySelector("#process-rows");
const emptyState = document.querySelector("#empty-state");
const filterInput = document.querySelector("#process-filter");
const reloadButton = document.querySelector("#reload-button");

let currentSnapshot = null;
let filterText = "";
let snapshotLoadState = "loading";
let lastLoadError = null;

function ageLabel(snapshotAt, sampleAt) {
  if (
    !Number.isSafeInteger(snapshotAt) || snapshotAt < 0 ||
    !Number.isSafeInteger(sampleAt) || sampleAt < 0
  ) {
    return "Age unavailable (invalid timestamp)";
  }
  if (sampleAt > snapshotAt) return "Sample timestamp is ahead of the snapshot clock";

  const ageMs = snapshotAt - sampleAt;
  if (ageMs === 0) return "Sampled in the snapshot millisecond";
  const ageSeconds = Math.floor(ageMs / 1000);
  return ageSeconds > 0 ? `Last sampled ${ageSeconds}s ago` : "Last sampled less than 1s ago";
}

function metricCell(metric, snapshotAt, formatValue) {
  const cell = document.createElement("td");
  const primary = document.createElement("span");
  primary.textContent = metric.value == null ? "Unknown" : formatValue(metric.value);
  cell.append(primary);

  if (metric.status) {
    const reason = document.createElement("span");
    reason.className = "metric-status";
    reason.textContent = metric.status;
    cell.append(reason);
  }

  const age = document.createElement("span");
  age.className = "metric-age";
  age.textContent = metric.sampledAtUnixMs == null
    ? "Timestamp unavailable"
    : ageLabel(snapshotAt, metric.sampledAtUnixMs);
  cell.append(age);
  return cell;
}

function renderProcesses(snapshot) {
  const query = filterText.trim().toLocaleLowerCase();
  const visibleProcesses = snapshot.processes.filter((process) => {
    const name = process.name ?? "unknown process";
    return `${name} ${process.pid}`.toLocaleLowerCase().includes(query);
  });

  rowContainer.replaceChildren();
  for (const process of visibleProcesses) {
    const row = document.createElement("tr");
    const name = document.createElement("td");
    const label = document.createElement("span");
    label.className = "process-name";
    label.textContent = process.name ?? "Unknown process";
    name.append(label);
    const observation = document.createElement("span");
    observation.className = process.observedInSnapshot
      ? "process-observation"
      : "process-observation stale";
    observation.textContent = process.observedInSnapshot
      ? "Observed in this scan"
      : "Retained from an earlier partial scan · stale";
    name.append(observation);
    if (!process.identityVerified) {
      const identityNote = document.createElement("span");
      identityNote.className = "metric-status";
      identityNote.textContent = "Start time unavailable; PID reuse is unverified";
      name.append(identityNote);
    }
    row.append(name);

    const pid = document.createElement("td");
    pid.textContent = String(process.pid);
    row.append(pid);
    row.append(metricCell(process.cpu, snapshot.sampledAtUnixMs, (value) => `${value.toFixed(1)}%`));
    row.append(metricCell(process.memoryRss, snapshot.sampledAtUnixMs, (bytes) => `${(bytes / 1048576).toFixed(1)} MiB`));
    rowContainer.append(row);
  }

  emptyState.hidden = visibleProcesses.length !== 0;
}

function renderSnapshotStatus() {
  if (!currentSnapshot) {
    statusRegion.textContent = snapshotLoadState === "loading"
      ? "Loading controlled fixture…"
      : `Fixture snapshot unavailable: ${lastLoadError}`;
    return;
  }

  const completeness = currentSnapshot.complete
    ? "Complete snapshot"
    : "Partial snapshot · unseen rows retained";
  const loadStatus = snapshotLoadState === "failed"
    ? `Previous snapshot retained · reload failed: ${lastLoadError}`
    : snapshotLoadState === "loading"
      ? "Refreshing · existing snapshot shown"
      : "Snapshot current";
  statusRegion.textContent = `${loadStatus} · ${completeness} · sequence ${currentSnapshot.sequence} · ${currentSnapshot.processes.length} processes`;
}

async function loadSnapshot() {
  reloadButton.disabled = true;
  snapshotLoadState = "loading";
  lastLoadError = null;
  renderSnapshotStatus();
  try {
    const snapshot = await window.__TAURI__.core.invoke("get_process_snapshot");
    currentSnapshot = snapshot;
    snapshotLoadState = "ready";
    renderProcesses(snapshot);
    renderSnapshotStatus();
  } catch (error) {
    snapshotLoadState = "failed";
    lastLoadError = String(error);
    renderSnapshotStatus();
  } finally {
    reloadButton.disabled = false;
  }
}

filterInput.addEventListener("input", (event) => {
  filterText = event.currentTarget.value;
  if (currentSnapshot) renderProcesses(currentSnapshot);
});

reloadButton.addEventListener("click", loadSnapshot);
loadSnapshot();
