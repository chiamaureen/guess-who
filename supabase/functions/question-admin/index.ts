import { createClient } from '@supabase/supabase-js'
import { handleAdmin } from './handler.ts'

function keys(name: string) {
  return Object.values(JSON.parse(Deno.env.get(name) ?? '{}')).filter(
    (key): key is string => typeof key === 'string' && !!key,
  )
}
const client = createClient(
  Deno.env.get('SUPABASE_URL')!,
  keys('SUPABASE_SECRET_KEYS')[0] ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  },
)
Deno.serve((request) =>
  handleAdmin(request, {
    origins: (Deno.env.get('ROOM_SYSTEM_ALLOWED_ORIGINS') ?? '').split(',').map((origin) => origin.trim()),
    keys: keys('SUPABASE_PUBLISHABLE_KEYS'),
    async identify(token) {
      const { data, error } = await client.auth.getUser(token)
      if (!error && data.user && !data.user.is_anonymous && data.user.email_confirmed_at) return data.user.id
    },
    async execute(actor, op, payload) {
      const { data, error } = await client.rpc('question_admin_action', { actor_id: actor, op, payload })
      if (error) throw new Error(error.code === 'P0001' ? error.message : 'UNAVAILABLE')
      return data
    },
  }),
)
