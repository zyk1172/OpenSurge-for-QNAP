import { createContext, useContext, type ReactNode } from 'react'
import { useDeviceTraffic } from '../hooks/useDeviceTraffic'

const DeviceTrafficContext = createContext<ReturnType<typeof useDeviceTraffic>>({ traffic: null, history: [], error: '' })

export function DeviceTrafficProvider({ gateway, enabled, children }: { gateway?: string; enabled: boolean; children: ReactNode }) {
  const sample = useDeviceTraffic(gateway, enabled)
  return <DeviceTrafficContext value={sample}>{children}</DeviceTrafficContext>
}

export function useSharedDeviceTraffic() {
  return useContext(DeviceTrafficContext)
}
