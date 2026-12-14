export function GET() {
  return Response.json({ greeting: process.env.GREETING ?? null });
}

export async function POST(request: Request) {
  return Response.json({ received: await request.json() });
}
