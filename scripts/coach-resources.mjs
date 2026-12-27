import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

// Fixed script. Only numeric PIDs travel over stdin, never PowerShell source.
// Sum the process shares of each physical engine before taking the busiest
// engine, so simultaneously active copy/3D engines do not inflate utilization.
const counters = String.raw`
$ids = [int[]]([Console]::ReadLine().Split(','))
function Write-Sample($readings) {
  $processes = Get-Process -Id $ids -ErrorAction SilentlyContinue
  if (!$processes) { exit }
  $bytes = ($processes | Measure-Object -Property WorkingSet64 -Sum).Sum
  $engines = @{}
  foreach ($reading in $readings) {
    if ($reading.Status -le 1 -and $reading.InstanceName -match '^pid_([0-9]+)_(luid_.*)$' -and $ids -contains [int]$Matches[1]) {
      $engines[$Matches[2]] += $reading.CookedValue
    }
  }
  $peak = ($engines.Values | Measure-Object -Maximum).Maximum
  [Console]::WriteLine((ConvertTo-Json -Compress -InputObject @{bytes=$bytes; peak=$peak}))
}
$deadline = [DateTime]::UtcNow.AddSeconds(305)
Write-Sample $null
try {
  Get-Counter '\GPU Engine(*)\Utilization Percentage' -MaxSamples 305 -ErrorAction SilentlyContinue |
    ForEach-Object { Write-Sample $_.CounterSamples }
} catch {}
while ([DateTime]::UtcNow -lt $deadline) {
  Start-Sleep -Seconds 1
  Write-Sample $null
}
`;

/** Optional Windows sampling. One initial browser PID set per attempt. */
export function startSampler() {
  let child, closed, sampledPids = 0;
  const memory = [], gpu = [];
  const kill = () => { if (child && child.exitCode === null && !child.killed) child.kill(); };
  return {
    sample(pids) {
      if (child || process.platform !== "win32" || !Array.isArray(pids)) return;
      const ids = [...new Set(pids.filter(id => Number.isInteger(id) && id > 0 && id <= 2147483647))];
      if (!ids.length || ids.length > 128) return;
      sampledPids = ids.length;
      child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", counters], {
        windowsHide: true, shell: false, stdio: ["pipe", "pipe", "ignore"]
      });
      process.once("exit", kill);
      const timer = setTimeout(kill, 310_000).unref();
      child.once("error", () => {});
      closed = new Promise(resolve => child.once("close", () => {
        clearTimeout(timer);
        process.off("exit", kill);
        resolve();
      }));
      child.stdin.on("error", () => {});
      child.stdin.end(ids.join(",") + "\n");
      createInterface({ input: child.stdout }).on("line", line => {
        try {
          const { bytes, peak } = JSON.parse(line);
          if (Number.isFinite(bytes) && bytes > 0) memory.push(bytes / 1048576);
          if (Number.isFinite(peak) && peak >= 0) gpu.push(Math.min(100, peak));
        } catch { /* Ignore malformed samples, never substitute a zero. */ }
      });
    },
    async stop() {
      kill();
      await closed;
      const round = value => Number(value.toFixed(2));
      return {
        sampledPids,
        memorySamples: memory.length,
        peakWorkingSetMiB: memory.length ? round(Math.max(...memory)) : null,
        gpuSamples: gpu.length,
        meanBusiestEnginePct: gpu.length ? round(gpu.reduce((a, b) => a + b) / gpu.length) : null,
        peakBusiestEnginePct: gpu.length ? round(Math.max(...gpu)) : null,
        note: "Initial Chrome PIDs only. Summed working sets may double-count shared pages. GPU is the busiest engine per sample. Null means unavailable."
      };
    }
  };
}
