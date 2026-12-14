export const revalidate = 10;

export default function Isr() {
  return <p>Rendered at {new Date().toISOString()}</p>;
}
