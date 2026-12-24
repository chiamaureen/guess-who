export function realtimeEnabled(environment: { VITE_ENABLE_REALTIME?: string } = import.meta.env) {
  return environment.VITE_ENABLE_REALTIME === 'true'
}

export const competitionEnabled = import.meta.env.VITE_ENABLE_COMPETITION === 'true'
