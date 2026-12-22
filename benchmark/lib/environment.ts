/*
 * The environment recorded with every result: date, Node, platform, CPU, cores, memory and the 1/5/15-minute load at
 * the start and at the end of the run. A run is marked `load: "high"` when the 1-minute load at either end exceeds a
 * quarter of the cores; such a result is not used to justify a claim.
 */
import os from "node:os"

export interface Load { start: number[], end: number[] }

export interface Environment {
  date: string
  node: string
  platform: string
  cpu: string
  cores: number
  memoryGB: number
  loadAverage: Load
  load: "normal" | "high"
}

const loadNow = () => os.loadavg().map((x) => Math.round(x * 100) / 100)

export const startEnvironment = () => {
  const date = new Date().toISOString()
  const start = loadNow()
  return (): Environment => {
    const end = loadNow()
    const cores = os.cpus().length
    return {
      date,
      node: process.version,
      platform: `${os.platform()} ${os.release()} ${os.arch()}`,
      cpu: os.cpus()[0]?.model ?? os.arch(),
      cores,
      memoryGB: Math.round(os.totalmem() / 2 ** 30),
      loadAverage: { start, end },
      load: Math.max(start[0], end[0]) > cores / 4 ? "high" : "normal",
    }
  }
}
