// Axios instance pointed at the Express backend
// All signal reads, status updates, and HubSpot pushes go through here

import axios from 'axios'
import { supabase } from './supabase.js'

const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || 'http://localhost:4000',
  headers: {
    // Sent on every request — server rejects POST/PATCH without this header.
    // Browsers cannot set custom headers cross-site without a CORS preflight,
    // which our CORS whitelist will block, preventing CSRF attacks.
    'X-Requested-With': 'XMLHttpRequest',
  },
})

// Attach the Supabase JWT to every request so the backend can verify the session.
// getSession() reads from memory/localStorage — no network round-trip.
api.interceptors.request.use(
  async (config) => {
    try {
      const { data: { session } } = await supabase.getSession()
      if (session?.access_token) {
        config.headers.Authorization = `Bearer ${session.access_token}`
      }
    } catch {
      // Session unavailable — request proceeds without auth and backend will return 401
    }
    return config
  },
  (error) => Promise.reject(error)
)

// If the backend returns 401, attempt a session refresh and retry once.
// Only sign out and redirect to /login if the refresh itself fails.
// This prevents an infinite loop where the login page bounces the user back
// because the session still exists in localStorage.
api.interceptors.response.use(
  response => response,
  async (error) => {
    const originalRequest = error.config
    if (error.response?.status === 401 && !originalRequest._retry) {
      originalRequest._retry = true
      try {
        const { data: { session }, error: refreshError } = await supabase.auth.refreshSession()
        if (!refreshError && session?.access_token) {
          originalRequest.headers.Authorization = `Bearer ${session.access_token}`
          return api(originalRequest)
        }
      } catch {
        // refresh threw — fall through to sign out
      }
      // Refresh failed — clear the stale session so the login page doesn't bounce back
      await supabase.auth.signOut()
      window.location.href = '/login'
      return new Promise(() => {})
    }
    return Promise.reject(error)
  }
)

export default api
