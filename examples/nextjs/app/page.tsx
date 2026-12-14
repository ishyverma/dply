import { headers } from "next/headers";
import Link from "next/link";

async function greet(form: FormData) {
  "use server";
  console.log(`hello ${form.get("name")}`);
}

export default async function Home() {
  const host = (await headers()).get("host");
  return (
    <main>
      <h1>It works</h1>
      <p>Served from {host}</p>
      <p>Version {process.env.NEXT_PUBLIC_VERSION ?? "local"}</p>
      <form action={greet}>
        <input name="name" aria-label="Name" />
        <button type="submit">Send</button>
      </form>
      <Link href="/isr">Cached page</Link>
    </main>
  );
}
