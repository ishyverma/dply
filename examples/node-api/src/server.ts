import express from "express";

const app = express();
app.use(express.json());

const notes: { id: number; text: string }[] = [];

app.get("/", (_req, res) => {
  res.send(`Hello from Express on AWS Lambda, deployed with dply. Version ${process.env.APP_VERSION ?? "one"}`);
});

app.get("/api/notes", (_req, res) => {
  res.json(notes);
});

// Notes live in memory, so each copy of the server has its own. A real app would use a database.
app.post("/api/notes", (req, res) => {
  const note = { id: notes.length + 1, text: String(req.body?.text ?? "") };
  notes.push(note);
  res.status(201).json(note);
});

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => console.log(`Listening on port ${port}`));
