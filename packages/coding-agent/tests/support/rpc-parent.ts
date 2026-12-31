const child = Bun.spawn(process.argv.slice(2), {
  stdin: "pipe",
  stdout: "pipe",
  stderr: "pipe",
  detached: true,
});

void (async () => {
  for await (const chunk of Bun.stdin.stream()) {
    child.stdin.write(chunk);
    await child.stdin.flush();
  }
  await child.stdin.end();
})();
void (async () => {
  for await (const chunk of child.stderr) process.stderr.write(chunk);
})();
for await (const chunk of child.stdout) process.stdout.write(chunk);
process.exit(await child.exited);
