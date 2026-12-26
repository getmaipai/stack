import { readFileSync } from "@/lib/fs";
import os from "node:os";
import { raise } from "@/lib/health";
import type { MemoryReader, MemoryPressure, MemorySnapshot } from "@/lib/memory/types";

let warned = false;
function warning(detail: string): void { if (warned) return; warned = true; try { raise({ code: "memory-reader-degraded", severity: "warning", title: "Memory reader degraded", text: detail, cause: detail }); } catch { /* startup and tests may not have the database */ } }

function pressure(): MemoryPressure {
  const line = readFileSync("/proc/pressure/memory", "utf8").split("\n").find((entry) => entry.startsWith("some ")) ?? "";
  const avg10 = Number(line.match(/avg10=([0-9.]+)/)?.[1] ?? 0);
  return avg10 > 50 ? "critical" : avg10 > 10 ? "warn" : "normal";
}

export function createLinuxMemoryReader(): MemoryReader {
  let previous: MemorySnapshot | null = null;
  return {
    read: () => {
      try {
        const values = Object.fromEntries(readFileSync("/proc/meminfo", "utf8").split("\n").flatMap((line) => { const match = line.match(/^([^:]+):\s+(\d+)/); return match ? [[match[1]!.replaceAll(" ", ""), Number(match[2]) * 1024]] : []; }));
        const totalBytes = Number(values.MemTotal ?? os.totalmem()); const freeBytes = Number(values.MemAvailable ?? 0);
        previous = { totalBytes, freeBytes, availablePercent: totalBytes ? freeBytes / totalBytes * 100 : 0, pressure: (() => { try { return pressure(); } catch { return "normal" as const; } })(), degraded: false };
      } catch (error) { const detail = `The Linux memory ledger probe failed: ${(error as Error).message}`; warning(detail); if (previous) return { ...previous, degraded: true, probeError: detail }; return { totalBytes: os.totalmem(), availablePercent: 0, pressure: "normal", freeBytes: os.totalmem(), degraded: true, probeError: detail }; }
      if (previous) return { ...previous };
      return { totalBytes: os.totalmem(), availablePercent: 0, pressure: "normal", freeBytes: os.totalmem(), degraded: true };
    },
    processMemoryBytes: (pid) => {
      try { const line = readFileSync(`/proc/${pid}/status`, "utf8").split("\n").find((entry) => entry.startsWith("VmRSS:")); return line ? Number(line.replace(/\D/g, "")) * 1024 : null; } catch { return null; }
    },
  };
}
