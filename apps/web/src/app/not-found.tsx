import Link from "next/link";

export default function NotFound() {
  return (
    <main className="min-h-screen bg-black text-white flex items-center justify-center p-6">
      <div className="w-full max-w-md rounded-2xl border border-white/10 bg-black p-6 text-center">
        <p className="text-xs font-mono text-zinc-400">404</p>
        <h1 className="mt-2 text-xl font-semibold">Page not found</h1>
        <p className="mt-3 text-sm text-zinc-400">The page you’re looking for doesn’t exist.</p>
        <Link
          href="/"
          className="mt-6 inline-block rounded-full bg-white px-5 py-2 text-sm font-medium text-black hover:bg-zinc-200"
        >
          Go home
        </Link>
      </div>
    </main>
  );
}
