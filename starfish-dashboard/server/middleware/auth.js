// Supabase JWT verification middleware.
// Every /api route passes through this — requests without a valid token get 401.
// The frontend sends `Authorization: Bearer <token>` via the Axios request interceptor
// in src/lib/api.js. The token comes from supabase.auth.getSession().

import { supabase } from '../lib/supabase.js'

export async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: missing token.' })
  }

  const token = authHeader.slice(7)

  try {
    const { data: { user }, error } = await supabase.auth.getUser(token)
    if (error || !user) {
      return res.status(401).json({ error: 'Unauthorized: invalid or expired session.' })
    }
    req.user = user
    next()
  } catch (err) {
    console.error('[Auth] Token verification failed:', err.message)
    return res.status(401).json({ error: 'Unauthorized: could not verify session.' })
  }
}
