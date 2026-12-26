/**
 * Who already listens on the ports Osinara needs.
 *
 * Exports:
 * - `INSTALLER_PORTS`: the local entrance (8082) and the two public ports of HTTPS.
 * - `collectPortListeners`: listeners with the owning program, read from /proc.
 * - `parseListeningSockets`: the kernel's socket table format.
 * - `describePorts`: free or taken, by whom, in words. 80 and 443 choose the HTTPS mode, so a taken
 *   port is an answer here and not a finding.
 * - `describeEdgePortConflict`: 8082 has no alternative, so there a stranger does stop the installation.
 *
 * /proc needs no tool to be installed, unlike `ss`. Containers published without docker-proxy
 * (`userland-proxy: false`) hold no socket and are invisible here.
 */
import type { HostFinding } from "./host-checks.js";
import type { HostFiles } from "./host-files.js";

export const INSTALLER_PORTS = { edge: 8082, http: 80, https: 443 } as const;

const SOCKET_TABLES = ["/proc/net/tcp", "/proc/net/tcp6"] as const;
const LISTEN_STATE = "0A";
const CONTAINER_PROXY = "docker-proxy";
/** The local entrance is published on 127.0.0.1 only; listeners of other interfaces do not collide. */
const LOOPBACK_COLLISIONS: readonly string[] = ["0.0.0.0", "127.0.0.1", "::"];

export interface ListeningSocket {
  readonly address: string;
  readonly inode: string;
  readonly port: number;
}

export interface PortListener {
  readonly address: string;
  readonly pid: number | null;
  readonly port: number;
  /** Null when the kernel does not tell which process holds the socket. */
  readonly processName: string | null;
}

export interface PortStatus {
  /** Null when the port is free. */
  readonly explanation: string | null;
  /** Empty when the port is free. */
  readonly owners: readonly PortListener[];
  readonly port: number;
}

export interface PortReport {
  readonly edge: PortStatus;
  readonly http: PortStatus;
  readonly https: PortStatus;
}

/** The kernel prints every 32-bit word of an address in the byte order of the (x86) processor. */
function decodeAddress(hex: string): string {
  const bytes = (hex.match(/.{8}/gu) ?? [])
    .flatMap((word) => (word.match(/../gu) ?? []).reverse())
    .map((byte) => Number.parseInt(byte, 16));
  if (bytes.length === 4) return bytes.join(".");
  const mapped = bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 255 && bytes[11] === 255;
  if (mapped) return bytes.slice(12).join(".");
  const groups = Array.from({ length: 8 }, (_, index) =>
    ((bytes[index * 2]! << 8) | bytes[index * 2 + 1]!).toString(16));
  return new URL(`http://[${groups.join(":")}]/`).hostname.slice(1, -1);
}

export function parseListeningSockets(table: string): ListeningSocket[] {
  const sockets: ListeningSocket[] = [];
  for (const line of table.split("\n")) {
    const columns = line.trim().split(/\s+/u);
    const local = /^([0-9A-F]{8}|[0-9A-F]{32}):([0-9A-F]{4})$/u.exec(columns[1] ?? "");
    const inode = columns[9];
    if (!local || columns[3] !== LISTEN_STATE || inode === undefined) continue;
    sockets.push({ address: decodeAddress(local[1]!), inode, port: Number.parseInt(local[2]!, 16) });
  }
  return sockets;
}

/** Processes are walked from the oldest, so a server is named by its main process, not by a worker. */
async function findSocketOwners(
  files: HostFiles,
  inodes: ReadonlySet<string>,
): Promise<Map<string, { pid: number; processName: string | null }>> {
  const owners = new Map<string, { pid: number; processName: string | null }>();
  const pids = ((await files.listDirectory("/proc")) ?? [])
    .filter((entry) => /^\d+$/u.test(entry))
    .map(Number)
    .sort((left, right) => left - right);
  for (const pid of pids) {
    if (owners.size === inodes.size) break;
    for (const descriptor of (await files.listDirectory(`/proc/${pid}/fd`)) ?? []) {
      const target = await files.readLink(`/proc/${pid}/fd/${descriptor}`);
      const inode = /^socket:\[(\d+)\]$/u.exec(target ?? "")?.[1];
      if (inode === undefined || !inodes.has(inode) || owners.has(inode)) continue;
      const processName = (await files.readText(`/proc/${pid}/comm`))?.trim() || null;
      owners.set(inode, { pid, processName });
    }
  }
  return owners;
}

export async function collectPortListeners(
  files: HostFiles,
  ports: readonly number[],
): Promise<PortListener[]> {
  const sockets: ListeningSocket[] = [];
  for (const path of SOCKET_TABLES) {
    // The second table does not exist on servers with IPv6 switched off.
    const table = await files.readText(path);
    if (table !== null) sockets.push(...parseListeningSockets(table));
  }
  const wanted = sockets.filter((socket) => ports.includes(socket.port));
  if (wanted.length === 0) return [];
  const owners = await findSocketOwners(files, new Set(wanted.map((socket) => socket.inode)));
  return wanted.map(({ address, inode, port }) => {
    const owner = owners.get(inode);
    return { address, pid: owner?.pid ?? null, port, processName: owner?.processName ?? null };
  });
}

function nameOwner(processName: string | null): string {
  if (processName === null) return "программа, имя которой система не показывает";
  if (processName === CONTAINER_PROXY) return "контейнер Docker";
  return `программа ${processName}`;
}

function portStatus(port: number, owners: readonly PortListener[]): PortStatus {
  const names = [...new Set(owners.map((owner) => nameOwner(owner.processName)))];
  return {
    explanation: names.length === 0 ? null : `Порт ${port} уже занят: ${names.join(", ")}`,
    owners,
    port,
  };
}

export function describePorts(listeners: readonly PortListener[]): PortReport {
  const on = (port: number): PortListener[] => listeners.filter((listener) => listener.port === port);
  return {
    edge: portStatus(
      INSTALLER_PORTS.edge,
      on(INSTALLER_PORTS.edge).filter((listener) => LOOPBACK_COLLISIONS.includes(listener.address)),
    ),
    http: portStatus(INSTALLER_PORTS.http, on(INSTALLER_PORTS.http)),
    https: portStatus(INSTALLER_PORTS.https, on(INSTALLER_PORTS.https)),
  };
}

/** Osinara's own container also holds this port on a repeated run; only the caller can tell. */
export function describeEdgePortConflict(report: PortReport): HostFinding | null {
  if (report.edge.explanation === null) return null;
  return {
    code: "OSINARA_HOST_PORT_TAKEN",
    hint: `Через этот порт Osinara принимает сообщения внутри сервера. Остановите эту программу или переведите её на другой порт и повторите установку. Кто занял порт, покажет команда: ss -ltnp 'sport = :${report.edge.port}'`,
    message: report.edge.explanation,
    severity: "block",
  };
}
