import { useState } from 'react'
import { Capacitor } from '@capacitor/core'
import { supabase } from '../supabaseClient'

export default function Login() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  // Password sign-in exists for accounts that have a password set - in
  // practice the App Store / Google Play review demo account, since a
  // reviewer has no way to open a magic-link email. Regular neighbors never
  // set a password, so for them this option simply doesn't work.
  const [usePassword, setUsePassword] = useState(false)
  const [sent, setSent] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)
    setError(null)
    // On iOS/Android, the app's real address is a private local one, not
    // the website URL - so the sign-in link needs to point at the custom
    // "shuttlerides://" scheme those apps register (see src/lib/deeplink.ts)
    // instead of the website, or tapping it would just open a browser
    // instead of the app. The web build keeps redirecting to itself.
    const redirectTo = Capacitor.isNativePlatform()
      ? 'shuttlerides://login-callback'
      : // Use the full current path, not just the origin: on GitHub Pages
        // the app lives under a subpath (https://<user>.github.io/<repo>/),
        // and window.location.origin alone points at the bare github.io
        // root, which has no Pages site and 404s.
        window.location.origin + window.location.pathname

    const { error } = await supabase.auth.signInWithOtp({
      email,
      options: { emailRedirectTo: redirectTo }
    })
    setLoading(false)
    if (error) {
      setError(error.message)
      return
    }
    setSent(true)
  }

  async function handlePasswordSubmit(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)
    setError(null)
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password })
    setLoading(false)
    // The session arrives through App's onAuthStateChange listener, same as
    // after a magic link - nothing more to do on success. Deliberately one
    // generic message so this can't be used to probe which emails exist.
    if (error) setError('Incorrect email or password.')
  }

  return (
    <div style={{ padding: '2rem 1.25rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 20 }}>
        <span style={{ fontWeight: 500, fontSize: 16 }}>The Neighborhood Lift</span>
      </div>

      {usePassword ? (
        <form onSubmit={handlePasswordSubmit}>
          <p className="muted" style={{ fontSize: 14, marginTop: 0 }}>
            Sign in with your email and password.
          </p>
          <input
            type="email"
            required
            placeholder="name@email.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoCapitalize="none"
            autoCorrect="off"
            style={{ marginBottom: 10 }}
          />
          <input
            type="password"
            required
            placeholder="Password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            style={{ marginBottom: 10 }}
          />
          {error && <p style={{ color: 'var(--danger)', fontSize: 13, marginTop: 0 }}>{error}</p>}
          <button className="primary" type="submit" disabled={loading} style={{ width: '100%' }}>
            {loading ? 'Signing in…' : 'Sign in'}
          </button>
          <p className="hint" style={{ marginTop: 12 }}>
            Only for accounts that already have a password set, such as the App Review demo account.{' '}
            <button
              type="button"
              className="ghost"
              style={{ height: 'auto', padding: 0, textDecoration: 'underline' }}
              onClick={() => {
                setUsePassword(false)
                setError(null)
              }}
            >
              Use a magic link instead
            </button>
          </p>
        </form>
      ) : sent ? (
        <div className="card">
          <p style={{ margin: 0, fontSize: 14 }}>
            Check <strong>{email}</strong> for a sign-in link.
          </p>
          <p className="hint" style={{ marginTop: 8 }}>
            Didn't get it? Check spam, or{' '}
            <button className="ghost" style={{ height: 'auto', padding: 0, textDecoration: 'underline' }} onClick={() => setSent(false)}>
              try a different email
            </button>
            .
          </p>
        </div>
      ) : (
        <form onSubmit={handleSubmit}>
          <p className="muted" style={{ fontSize: 14, marginTop: 0 }}>
            Enter your email and we'll send a link to sign in.
          </p>
          <input
            type="email"
            required
            placeholder="name@email.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            style={{ marginBottom: 10 }}
          />
          {error && (
            <p style={{ color: 'var(--danger)', fontSize: 13, marginTop: 0 }}>{error}</p>
          )}
          <button className="primary" type="submit" disabled={loading} style={{ width: '100%' }}>
            {loading ? 'Sending…' : 'Send magic link'}
          </button>
          <p className="hint" style={{ marginTop: 12 }}>
            No password needed.{' '}
            <button
              type="button"
              className="ghost"
              style={{ height: 'auto', padding: 0, textDecoration: 'underline' }}
              onClick={() => {
                setUsePassword(true)
                setError(null)
              }}
            >
              Sign in with a password
            </button>
          </p>
        </form>
      )}
    </div>
  )
}
