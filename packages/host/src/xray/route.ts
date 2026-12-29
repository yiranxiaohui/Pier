import { spawn } from "node:child_process";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { PierProtocolError } from "@pier/protocol";
import type { StoredNode } from "./nodes.ts";

const host = "127.0.0.1";

function listen(server: Server): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, host, () => {
			const address = server.address();
			if (address && typeof address !== "string") resolve(address.port);
			else reject(new Error("Missing address"));
		});
	});
}

function launch(executable: string, nodes: StoredNode[], port?: number) {
	const child = spawn(executable, ["run", ...(!port ? ["-test"] : []), "-format", "json", "-config", "stdin:"], {
		windowsHide: true,
		stdio: ["pipe", "pipe", "pipe"],
	});
	// stdin avoids secrets in process arguments and temporary files. Never relay Xray diagnostics to the UI.
	child.stdin.on("error", () => {});
	child.stdin.end(
		JSON.stringify({
			log: { loglevel: "warning" },
			inbounds: port ? [{ listen: host, port, protocol: "http", settings: {} }] : [],
			outbounds: nodes.map((node) => node.outbound),
		}),
	);
	return child;
}

export async function checkNodes(executable: string, nodes: StoredNode[]) {
	if (!nodes.length) return;
	const ok = await new Promise<boolean>((resolve) => {
		const child = launch(executable, nodes);
		child.stdout.resume();
		child.stderr.resume();
		const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
		child.once("error", () => resolve(false));
		child.once("close", (code) => {
			clearTimeout(timer);
			resolve(code === 0);
		});
	});
	if (!ok)
		throw new PierProtocolError("CONFLICT", "Xray 无法加载节点配置，请检查节点参数和内核版本（建议 26.12.22）。");
}

/** One worker per active node, shared by concurrent connections. Retire old workers after their last tunnel closes. */
class Worker {
	private readonly connections = new Set<Socket>();
	private readonly ready: Promise<number>;
	private child?: ReturnType<typeof launch>;
	private idle?: ReturnType<typeof setTimeout>;
	private stopped = false;

	constructor(
		executable: () => Promise<string>,
		node: StoredNode,
		private readonly forget: () => void,
	) {
		this.ready = this.start(executable, node);
	}

	private async start(prepare: () => Promise<string>, node: StoredNode) {
		const executable = await prepare();
		if (this.stopped) throw new Error("Stopped");
		const reservation = createServer();
		const port = await listen(reservation);
		await new Promise<void>((resolve) => reservation.close(() => resolve()));
		if (this.stopped) throw new Error("Stopped");
		const child = launch(executable, [node], port);
		this.child = child;
		await new Promise<void>((resolve, reject) => {
			// Wait for Xray itself to confirm it owns the port, not just a successful TCP connect.
			const timer = setTimeout(() => {
				this.stop();
				reject(new Error("Xray timeout"));
			}, 5000);
			let output = "";
			const read = (data: Buffer) => {
				output = (output + data.toString()).slice(-2048);
				if (!/core: Xray [\w.-]+ started/.test(output)) return;
				clearTimeout(timer);
				child.stdout.off("data", read);
				child.stderr.off("data", read);
				resolve();
			};
			child.stdout.on("data", read);
			child.stderr.on("data", read);
			child.once("error", reject);
			child.once("close", () => {
				clearTimeout(timer);
				this.stop();
				reject(new Error("Xray stopped"));
			});
		});
		return port;
	}

	async attach(client: Socket) {
		clearTimeout(this.idle);
		this.connections.add(client);
		client.on("error", () => client.destroy());
		client.once("close", () => {
			this.connections.delete(client);
			if (!this.connections.size && !this.stopped) {
				this.idle = setTimeout(() => this.stop(), 60_000);
				this.idle.unref();
			}
		});
		try {
			const port = await this.ready;
			if (this.stopped || client.destroyed) return;
			const upstream = createConnection({ host, port });
			upstream.on("error", () => client.destroy());
			upstream.once("close", () => client.destroy());
			client.once("close", () => upstream.destroy());
			client.pipe(upstream).pipe(client);
		} catch {
			this.stop();
		}
	}

	stop() {
		if (this.stopped) return;
		this.stopped = true;
		clearTimeout(this.idle);
		for (const socket of this.connections) socket.destroy();
		if (this.child && this.child.exitCode === null && !this.child.signalCode) this.child.kill("SIGKILL");
		this.forget();
	}
}

/** Keep the public-to-the-CLI loopback address stable while Xray is idle, restarting, or a feed refreshes. */
export class ProxyRoute {
	private readonly server = createServer((socket) => this.connect(socket));
	private readonly workers = new Set<Worker>();
	private current?: Worker;
	url = "";

	constructor(
		private node: StoredNode,
		private readonly executable: () => Promise<string>,
	) {}

	async open() {
		this.url = `http://${host}:${await listen(this.server)}`;
		this.server.unref();
	}

	update(node: StoredNode) {
		if (JSON.stringify(node.outbound) !== JSON.stringify(this.node.outbound)) this.current = undefined;
		this.node = node;
	}

	private connect(socket: Socket) {
		if (!this.current) {
			const worker = new Worker(this.executable, this.node, () => {
				this.workers.delete(worker);
				if (this.current === worker) this.current = undefined;
			});
			this.workers.add(worker);
			this.current = worker;
		}
		void this.current.attach(socket);
	}

	close() {
		this.server.close();
		for (const worker of this.workers) worker.stop();
	}
}
