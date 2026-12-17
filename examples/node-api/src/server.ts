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

// Called by dply on the schedule in dply.json. Visitors can't send x-dply-cron: 1, so they get a 404.
app.get("/api/cleanup", (req, res) => {
  if (req.headers["x-dply-cron"] !== "1") return void res.status(404).end();
  notes.length = 0;
  console.log("Cleared the notes");
  res.json({ cleared: true });
});

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => console.log(`Listening on port ${port}`));
