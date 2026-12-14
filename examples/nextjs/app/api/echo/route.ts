export async function POST(request: Request) {
  return Response.json({ received: await request.json() });
}
