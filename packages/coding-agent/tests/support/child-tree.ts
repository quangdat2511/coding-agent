import { createConfiguredChildLauncher } from "../../src/child-launcher.ts";
import { bunLikeShebang } from "./process.ts";

const cwd = process.cwd();
const children = createConfiguredChildLauncher();
if (!children.ok) throw new Error(children.message);
const grandchild = [...bunLikeShebang, "-e", 'console.log("ready"); setTimeout(() => {}, 15000)'];
const child = children.launcher.launch(
  [
    ...bunLikeShebang,
    "-e",
    `await Bun.spawn(${JSON.stringify(grandchild)}, {env:{},stdout:"inherit"}).exited`,
  ],
  { cwd, detached: process.platform !== "win32" },
);
try {
  const reader = child.stdout.getReader();
  if (!new TextDecoder().decode((await reader.read()).value).includes("ready"))
    throw new Error("Grandchild not ready");
  children.launcher.terminateAll();
  children.launcher.terminateAll();
  await child.exited;
  if (!(await reader.read()).done) throw new Error("Grandchild still writing");
  console.log("closed");
} finally {
  child.kill();
}
