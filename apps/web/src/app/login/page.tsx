"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { apiJson } from "@/lib/api";
import type { AuthResponse } from "@voice-assistant/shared";

export default function LoginPage() {
  const router = useRouter();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const path = mode === "login" ? "/api/auth/login" : "/api/auth/register";
      const body =
        mode === "login" ? { email, password } : { email, password, name: name || undefined };
      await apiJson<AuthResponse>(path, { method: "POST", body: JSON.stringify(body) });
      router.push("/");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="min-h-screen bg-[#09090b] text-zinc-100 flex items-center justify-center p-6 font-sans">
      <div className="w-full max-w-md rounded-2xl bg-zinc-900/60 border border-zinc-800/80 p-6 shadow-xl">
        <div className="mb-6">
          <div className="mb-2 text-center text-xs font-mono text-emerald-400">REAL-TIME VOICE ASSISTANT</div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {mode === "login" ? "Sign in" : "Create your account"}
          </h1>
          <p className="mt-2 text-sm text-zinc-400">
            {mode === "login"
              ? "Sign in to access your conversations, reminders, and voice history."
              : "Create an account to keep your conversations and reminders private."}
          </p>
        </div>

        <form onSubmit={onSubmit} className="space-y-4">
          {mode === "register" && (
            <label className="block">
              <span className="text-xs font-mono text-zinc-400">Name (optional)</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="mt-1 w-full rounded-xl bg-zinc-950/70 border border-zinc-800 px-3.5 py-2.5 text-sm focus:border-emerald-500/60 focus:outline-none"
                placeholder="Your name"
                autoComplete="name"
              />
            </label>
          )}
          <label className="block">
            <span className="text-xs font-mono text-zinc-400">Email</span>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="mt-1 w-full rounded-xl bg-zinc-950/70 border border-zinc-800 px-3.5 py-2.5 text-sm focus:border-emerald-500/60 focus:outline-none"
              placeholder="you@example.com"
              autoComplete="email"
            />
          </label>
          <label className="block">
            <span className="text-xs font-mono text-zinc-400">Password</span>
            <input
              type="password"
              required
              minLength={8}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="mt-1 w-full rounded-xl bg-zinc-950/70 border border-zinc-800 px-3.5 py-2.5 text-sm focus:border-emerald-500/60 focus:outline-none"
              placeholder={mode === "register" ? "At least 8 characters" : "Your password"}
              autoComplete={mode === "login" ? "current-password" : "new-password"}
            />
          </label>

          {error && (
            <div className="rounded-lg border border-rose-900 bg-rose-950/40 px-3 py-2 text-sm text-rose-300">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-300 py-2.5 text-sm font-semibold transition-colors disabled:opacity-50 cursor-pointer"
          >
            {loading ? "Please wait..." : mode === "login" ? "Sign in" : "Create account"}
          </button>
        </form>

        <div className="mt-5 text-sm text-zinc-400">
          {mode === "login" ? (
            <>
              New here?{" "}
              <button className="text-emerald-400 hover:underline cursor-pointer" onClick={() => setMode("register")}>
                Create an account
              </button>
            </>
          ) : (
            <>
              Already have an account?{" "}
              <button className="text-emerald-400 hover:underline cursor-pointer" onClick={() => setMode("login")}>
                Sign in
              </button>
            </>
          )}
        </div>
      </div>
    </main>
  );
}
