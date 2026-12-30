import { isBuiltInPreset } from '@deepseek-ai/dsh-agent-preset-registry/display'
import type { AgentPresetRoster } from '@deepseek-ai/dsh-agent-preset-registry/types'

// The profile form can lag behind the roster or be unavailable altogether.
// Newer hosts filter legacy and hidden presets before returning the roster.
export function sessionModes(roster:AgentPresetRoster, settings:{status:string;value?:{chatEnabled?:boolean} | undefined}, coding?:boolean) {
  const modern = settings.status==='ready' || 'legacyEnabled' in roster || 'legacyIds' in roster || 'unavailable' in roster
  const choices = roster.presets.filter(row => row.broken===undefined && (!isBuiltInPreset(row) || (modern
    ? row.id!=='chat' || row.isDefault || settings.value?.chatEnabled===true
    : coding || !['ptc','minimal'].includes(row.id))))
  return {modern,choices}
}
