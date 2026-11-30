import { useEffect, useState } from 'react'
import { api } from '../api'
import type { DeviceTraffic, TrafficHistoryPoint } from '../types'

const refreshIntervalMs = 2_000
const historyLimit = 30
export const gatewayLocalDeviceKey = 'gateway-local'

export function useDeviceTraffic(gateway?: string, enabled = true) {
  const [traffic, setTraffic] = useState<DeviceTraffic | null>(null)
  const [history, setHistory] = useState<TrafficHistoryPoint[]>([])
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    let fetching = false
    setTraffic(null)
    setHistory([])
    setError('')
    if (!enabled) return

    const refresh = async () => {
      if (fetching || document.visibilityState === 'hidden') return
      fetching = true
      try {
        const next = await api.deviceTraffic(controller.signal)
        if (controller.signal.aborted) return
        setTraffic(next)
        if (!next.connection_error) setHistory(current => appendTrafficPoint(current, next))
        setError('')
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        fetching = false
      }
    }

    void refresh()
    const timer = window.setInterval(() => void refresh(), refreshIntervalMs)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [gateway, enabled])

  return { traffic, history, error }
}

function appendTrafficPoint(history: TrafficHistoryPoint[], traffic: DeviceTraffic) {
  if (history.at(-1)?.sampled_at === traffic.sampled_at) return history
  const devices = Object.fromEntries(traffic.devices.map(device => [deviceKey(device.mac, device.ip), {
    upload: device.upload_rate ?? 0,
    download: device.download_rate ?? 0,
  }]))
  devices[gatewayLocalDeviceKey] = {
    upload: traffic.gateway_local.upload_rate ?? 0,
    download: traffic.gateway_local.download_rate ?? 0,
  }
  const point: TrafficHistoryPoint = {
    sampled_at: traffic.sampled_at,
    upload: traffic.gateway_rates?.upload ?? traffic.totals.upload_rate ?? 0,
    download: traffic.gateway_rates?.download ?? traffic.totals.download_rate ?? 0,
    devices,
  }
  const windowStart = Date.parse(point.sampled_at) - historyLimit * refreshIntervalMs
  return [...history.filter(sample => Date.parse(sample.sampled_at) >= windowStart), point].slice(-historyLimit)
}

export function deviceKey(mac: string, ip: string) {
  return `${mac.trim().toLowerCase()}-${ip.trim()}`
}
