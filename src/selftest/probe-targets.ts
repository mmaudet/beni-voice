import { SOURCES } from '../conversation/sources.ts';
import { makeServiceUrl } from '../http.ts';
import { USER_AGENT } from '../servers/met-norway.ts';

/** The services that the end-to-end tests call, each by the name that heads its column in the report. */
export type ProbeId = 'llm' | 'calendar' | 'mail' | 'chat' | 'weather' | 'web' | 'gradium';

/** A service that the end-to-end tests call, with the address that the probes ask. */
export interface ProbeTarget {
  readonly id: ProbeId;
  /** What the report calls it. */
  readonly label: string;
  /**
   * The address that is asked, with no credentials, no query and no fragment, even when the setting
   * that it comes from has some.
   */
  readonly url: string;
  /**
   * The User-Agent that the probe sets, or null when it sets none and sends the one that Node sends
   * by default. A probe sends a service nothing that the app's own calls do not send it, so only a
   * service that they name the app to is sent its name.
   */
  readonly userAgent: string | null;
}

/** The addresses that beni-voice's config and the settings of its servers give, as the tests use them. */
export interface ProbeSettings {
  /** The base URL of the language model's API, or null when the config could not be read. */
  readonly llmBaseUrl: string | null;
  /** The base URL of Gradium's API, or null when the config could not be read. */
  readonly gradiumUrl: string | null;
  /** The address of MET Norway's API. */
  readonly weatherUrl: string;
  /** The address of Staan's API. */
  readonly webUrl: string;
}

/** The services to probe, and why the others are left out. */
export interface ProbeTargets {
  readonly targets: readonly ProbeTarget[];
  /** Why a service is not probed, one sentence for each, in fixed words that hold no address. */
  readonly notes: readonly string[];
}

/**
 * Why the launcher gave nothing, as far as the report says it. What the launcher wrote on stderr is
 * left out: it names the account's instance and the path of the launcher's settings.
 */
export type LauncherFailure =
  | { readonly kind: 'not installed' }
  | { readonly kind: 'not started' }
  | { readonly kind: 'timeout'; readonly afterMs: number }
  | { readonly kind: 'exit'; readonly code: number }
  | { readonly kind: 'signal'; readonly signal: string };

/** What the Twake launcher printed on stdout, or how it failed. */
export type LauncherResult =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly failure: LauncherFailure };

/** Runs the Twake launcher with these arguments, and gives what it printed. */
export type RunLauncher = (command: string, args: readonly string[]) => Promise<LauncherResult>;

/** Where a probe asks at a service's address: the address itself, the root of its host or a path. */
type Spot = 'address' | 'root' | { readonly path: string };

/** A service, and the address that its settings give. */
interface Service {
  readonly id: ProbeId;
  readonly label: string;
  readonly address: string;
  readonly spot: Spot;
  /** The User-Agent that the app's own calls send it, for a service that they name the app to. */
  readonly userAgent?: string;
}

/** A target, or why a service has none. */
type TargetResult =
  | { readonly ok: true; readonly target: ProbeTarget }
  | { readonly ok: false; readonly note: string };

const LLM_LABEL = "the language model's gateway";

/**
 * Where each Twake service's address is in the environment that the launcher prints for its server,
 * and where a probe asks. Without credentials, the calendar's address and the mail's answer 401 as
 * they are, and the chat's homeserver lists the versions that it speaks.
 */
const TWAKE_ADDRESSES = [
  { source: 'calendar', variable: 'DAV_URL', spot: 'address' },
  { source: 'mail', variable: 'JMAP_SESSION_URL', spot: 'address' },
  { source: 'chat', variable: 'MATRIX_HOMESERVER_URL', spot: { path: '_matrix/client/versions' } },
] as const;

/**
 * Finds the services that the end-to-end tests call. The language model's and Gradium's addresses
 * come from the config, those of MET Norway and Staan from the settings of their servers, and
 * those of Twake from the launcher's own settings, which give the servers that it starts for the
 * tests their addresses. MET Norway, Staan and Gradium are asked at the root of their hosts, so that
 * no probe asks for a forecast, a search or a voice. A service whose address cannot be found is left
 * out with a note, and the others are still probed.
 */
export async function fetchProbeTargets(
  settings: ProbeSettings,
  runLauncher: RunLauncher,
): Promise<ProbeTargets> {
  const twake = await Promise.all(
    TWAKE_ADDRESSES.map((address) => fetchTwakeTarget(address, runLauncher)),
  );
  const results = [
    makeConfigTarget(
      { id: 'llm', label: LLM_LABEL, spot: { path: 'models' } },
      settings.llmBaseUrl,
    ),
    ...twake,
    makeTarget({
      id: 'weather',
      label: SOURCES.weather.displayName,
      address: settings.weatherUrl,
      spot: 'root',
      userAgent: USER_AGENT,
    }),
    makeTarget({
      id: 'web',
      label: SOURCES.web.displayName,
      address: settings.webUrl,
      spot: 'root',
    }),
    makeConfigTarget({ id: 'gradium', label: 'Gradium', spot: 'root' }, settings.gradiumUrl),
  ];
  return {
    targets: results.flatMap((result) => (result.ok ? [result.target] : [])),
    notes: results.flatMap((result) => (result.ok ? [] : [result.note])),
  };
}

/**
 * The target of a Twake service, from what the launcher prints with `status --print-env`: the
 * environment of the service's server, which holds the account's address and the command that gets
 * its token as well. Only the variable that holds the service's address is read, and nothing else
 * of the output is kept, said or sent.
 */
async function fetchTwakeTarget(
  address: (typeof TWAKE_ADDRESSES)[number],
  runLauncher: RunLauncher,
): Promise<TargetResult> {
  const { displayName, launch } = SOURCES[address.source];
  if (launch.kind !== 'twake') {
    return notProbed(displayName, 'its server is not started by the Twake launcher');
  }
  const printed = await runLauncher(launch.command, launch.printEnvArgs);
  if (!printed.ok) {
    return notProbed(displayName, describeLauncherFailure(printed.failure));
  }
  const base = readVariable(printed.stdout, address.variable);
  if (base === null) {
    return notProbed(displayName, 'the launcher gave no address');
  }
  return makeTarget({ id: address.source, label: displayName, address: base, spot: address.spot });
}

/** Why the launcher gave no address, in fixed words that name no instance, account or file. */
function describeLauncherFailure(failure: LauncherFailure): string {
  switch (failure.kind) {
    case 'not installed':
      return 'the launcher is not installed';
    case 'not started':
      return 'the launcher could not be started';
    case 'timeout':
      return `the launcher did not answer in ${String(failure.afterMs / 1000)} s`;
    case 'exit':
      return `the launcher gave no address (exit code ${String(failure.code)})`;
    case 'signal':
      return `the launcher gave no address (stopped by ${failure.signal})`;
  }
}

/** The value of a variable in what the launcher printed, one NAME=value per line, or null. */
function readVariable(output: string, name: string): string | null {
  const prefix = `${name}=`;
  const line = output.split(/\r?\n/).find((candidate) => candidate.startsWith(prefix));
  const value = line?.slice(prefix.length).trim() ?? '';
  return value === '' ? null : value;
}

/** The target of a service that the config gives the address of, or why the config gave none. */
function makeConfigTarget(service: Omit<Service, 'address'>, address: string | null): TargetResult {
  return address === null
    ? notProbed(service.label, 'the config could not be read')
    : makeTarget({ ...service, address });
}

/**
 * The target of a service at the address that its settings give. The setting may carry credentials
 * or a query, which a probe never sends.
 */
function makeTarget(service: Service): TargetResult {
  const url = makeProbeUrl(service.address, service.spot);
  return url === null
    ? notProbed(service.label, 'its address is not a web address')
    : {
        ok: true,
        target: {
          id: service.id,
          label: service.label,
          url,
          userAgent: service.userAgent ?? null,
        },
      };
}

function makeProbeUrl(address: string, spot: Spot): string | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return null;
  }
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  if (spot === 'address') {
    return url.toString();
  }
  return spot === 'root'
    ? new URL('/', url).toString()
    : makeServiceUrl(url.toString(), spot.path).toString();
}

/** A service that is left out of the probes, and why, in a sentence that holds no address. */
function notProbed(label: string, why: string): TargetResult {
  return { ok: false, note: `${label} is not probed: ${why}.` };
}
