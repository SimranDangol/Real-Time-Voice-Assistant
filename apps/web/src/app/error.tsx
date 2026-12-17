"use client";

export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main className="min-h-screen bg-black text-white flex items-center justify-center p-6">
      <div className="w-full max-w-md rounded-2xl border border-white/10 bg-black p-6 text-center">
        <p className="text-xs font-mono text-zinc-400">Something went wrong</p>
        <h1 className="mt-2 text-xl font-semibold">Unexpected error</h1>
        <p className="mt-3 text-sm text-zinc-400">
          {error.message || "The page failed to load. Please try again."}
        </p>
        <button
          type="button"
          onClick={reset}
          className="mt-6 rounded-full bg-white px-5 py-2 text-sm font-medium text-black hover:bg-zinc-200 cursor-pointer"
        >
          Try again
        </button>
      </div>
    </main>
  );
}
