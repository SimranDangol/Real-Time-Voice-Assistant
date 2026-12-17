"use client";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en">
      <body className="bg-black text-white">
        <main className="min-h-screen flex items-center justify-center p-6">
          <div className="w-full max-w-md rounded-2xl border border-white/10 bg-black p-6 text-center">
            <p className="text-xs font-mono text-zinc-400">Application error</p>
            <h1 className="mt-2 text-xl font-semibold">Something went wrong</h1>
            <p className="mt-3 text-sm text-zinc-400">
              {error.message || "An unexpected error occurred."}
            </p>
            <button
              type="button"
              onClick={reset}
              className="mt-6 rounded-full bg-white px-5 py-2 text-sm font-medium text-black hover:bg-zinc-200 cursor-pointer"
            >
              Reload
            </button>
          </div>
        </main>
      </body>
    </html>
  );
}
