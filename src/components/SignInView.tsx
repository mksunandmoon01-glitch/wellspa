import React, { useRef, useState } from 'react';
import { Eye, EyeOff, Lock } from 'lucide-react';
import { SPA_BANNER_IMAGE } from '../lib/seedStudio';
import { useStudio } from '../context/StudioContext';
import { ClientBookingPortal } from './ClientBookingPortal';
import { VenueLocationCard } from './VenueLocationCard';

interface SignInViewProps {
  onBackToBookingPortal?: () => void;
}

export function SignInView({ onBackToBookingPortal }: SignInViewProps = {}) {
  const {
    signInWithCredentials,
    authReady,
    authError,
    clearAuthError,
  } = useStudio();

  const [showPublicBooking, setShowPublicBooking] = useState(false);
  const [bannerFailed, setBannerFailed] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [localError, setLocalError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const emailInputRef = useRef<HTMLInputElement>(null);

  const openBookingPortal = () => {
    if (onBackToBookingPortal) {
      onBackToBookingPortal();
    } else {
      setShowPublicBooking(true);
    }
  };

  if (showPublicBooking) {
    return (
      <ClientBookingPortal
        publicMode
        onBackToSignIn={() => setShowPublicBooking(false)}
      />
    );
  }

  const focusLoginForm = () => {
    emailInputRef.current?.focus();
    emailInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setLocalError('');
    clearAuthError();

    const trimmedEmail = email.trim();
    if (!trimmedEmail || !password) {
      setLocalError('Please enter both your email address and password.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await signInWithCredentials(trimmedEmail, password);
      if (res.ok) {
        setPassword('');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      <header className="w-full border-b border-slate-200 bg-white">
        <div className="max-w-7xl mx-auto px-6 py-4 flex items-center justify-between gap-8">
          <span className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0">
            WELL SPA
          </span>
          <nav className="flex items-center gap-6 text-sm font-medium text-slate-600">
            <button
              type="button"
              onClick={openBookingPortal}
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Client Booking Portal
            </button>
          </nav>
          <button
            type="button"
            onClick={focusLoginForm}
            disabled={!authReady}
            className="px-4 py-2 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
          >
            Sign In
          </button>
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-6 py-12 lg:py-16 flex flex-col gap-12">
        {(authError || localError) && (
          <div
            role="alert"
            className="bg-rose-50 border border-rose-200 rounded-xl px-4 py-3 flex items-center justify-between gap-4 text-sm text-rose-800"
          >
            <span>{localError || authError}</span>
            <button
              type="button"
              onClick={() => {
                setLocalError('');
                clearAuthError();
              }}
              className="text-xs font-medium text-rose-700 hover:text-rose-900 underline shrink-0 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        <section className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
          <div className="lg:col-span-6 flex flex-col justify-center gap-6 py-2">
            <div className="space-y-3">
              <p className="text-xs font-medium text-teal-700 tracking-wide">
                WELL SPA Operations
              </p>
              <h1 className="font-display text-3xl lg:text-4xl font-bold tracking-tight text-slate-900 leading-tight [text-wrap:balance]">
                Calm, coordinated operations for modern wellness studios.
              </h1>
              <p className="text-sm text-slate-600 leading-relaxed max-w-xl">
                Sign in directly with your administrator, staff, or customer email and password. No Google or Firebase connection required.
              </p>
            </div>

            <form
              onSubmit={handleSubmit}
              className="bg-white border border-slate-200 rounded-xl p-6 space-y-4 max-w-md"
            >
              <div className="space-y-1.5">
                <label htmlFor="signin-email" className="text-xs font-medium text-slate-700">
                  Email or Login ID
                </label>
                <input
                  id="signin-email"
                  ref={emailInputRef}
                  type="text"
                  required
                  autoComplete="username"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="Your Email Address"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="signin-password" className="text-xs font-medium text-slate-700">
                  Password
                </label>
                <div className="relative">
                  <input
                    id="signin-password"
                    type={showPassword ? 'text' : 'password'}
                    required
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter your password"
                    className="w-full pl-3 pr-10 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={!authReady || submitting}
                className="w-full py-2.5 text-sm font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors disabled:opacity-50 cursor-pointer inline-flex items-center justify-center gap-2"
              >
                <Lock className="w-3.5 h-3.5" />
                <span>{submitting ? 'Signing In...' : 'Sign In Securely'}</span>
              </button>

              <p className="text-xs text-slate-500 text-center pt-1 border-t border-slate-100">
                New client?{' '}
                <button
                  type="button"
                  onClick={openBookingPortal}
                  className="font-medium text-teal-700 hover:text-teal-800 underline cursor-pointer"
                >
                  Sign up &amp; book in Client Booking Portal
                </button>
              </p>
            </form>
          </div>

          <div className="lg:col-span-6">
            <div className="h-full min-h-[300px] lg:min-h-[380px] rounded-xl overflow-hidden border border-slate-200 bg-slate-100 relative">
              {!bannerFailed ? (
                <img
                  src={SPA_BANNER_IMAGE}
                  alt="Minimalist travertine and oak massage suite at WELL SPA"
                  referrerPolicy="no-referrer"
                  onError={() => setBannerFailed(true)}
                  className="w-full h-full object-cover lg:h-full"
                />
              ) : (
                <div className="w-full h-full bg-gradient-to-br from-slate-200 via-teal-50 to-slate-100 flex items-center justify-center p-8 text-center">
                  <div className="space-y-2">
                    <p className="font-display text-lg font-semibold text-slate-800">
                      WELL SPA
                    </p>
                    <p className="text-sm text-slate-600">
                      4 Treatment Suites · Real-Time Booking &amp; Roster Control
                    </p>
                  </div>
                </div>
              )}
            </div>
          </div>
        </section>

        <VenueLocationCard />
      </main>
    </div>
  );
}
