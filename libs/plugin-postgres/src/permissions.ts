import { PluginError } from '@mirrorbase/db-plugin';
import { quoteIdent } from './sql';

/**
 * Who may do what. `pg_dump` without `--no-owner --no-acl` carries the owners and grants of the
 * OBJECTS inside the database; this snapshot carries what the dump cannot: the roles those
 * statements name (they live in the cluster, not in the database), the memberships between them,
 * and the owner and grants of the database itself.
 */
export interface PermissionSnapshot {
  /** Every non-system role the database's objects name, plus the groups they belong to. */
  readonly roles: readonly string[];
  readonly memberships: readonly { role: string; member: string }[];
  /** Owner of the database itself. */
  readonly owner: string | null;
  /** Privileges on the database itself (`grantee` null = PUBLIC). */
  readonly grants: readonly {
    grantee: string | null;
    privilege: string;
    grantable: boolean;
  }[];
}

/** The only privileges a database can carry; anything else in a snapshot is refused. */
const DATABASE_PRIVILEGES = new Set(['CONNECT', 'CREATE', 'TEMPORARY']);

/** Suffix of the file next to a dump that holds its snapshot. */
export const PERMISSIONS_SUFFIX = '.permissions.json';

/** One JSON line: the roles the database's objects use, their memberships, the database ACL. */
export const SNAPSHOT_SQL = `
WITH RECURSIVE ns AS (
  SELECT oid FROM pg_namespace
  WHERE nspname NOT IN ('pg_catalog', 'information_schema')
    AND nspname !~ '^pg_toast' AND nspname !~ '^pg_temp'
),
refs(oid) AS (
  SELECT datdba FROM pg_database WHERE datname = current_database()
  UNION SELECT (aclexplode(datacl)).grantee FROM pg_database WHERE datname = current_database()
  UNION SELECT relowner FROM pg_class WHERE relnamespace IN (SELECT oid FROM ns)
  UNION SELECT (aclexplode(relacl)).grantee FROM pg_class WHERE relacl IS NOT NULL AND relnamespace IN (SELECT oid FROM ns)
  UNION SELECT (aclexplode(a.attacl)).grantee FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE a.attacl IS NOT NULL AND c.relnamespace IN (SELECT oid FROM ns)
  UNION SELECT proowner FROM pg_proc WHERE pronamespace IN (SELECT oid FROM ns)
  UNION SELECT (aclexplode(proacl)).grantee FROM pg_proc WHERE proacl IS NOT NULL AND pronamespace IN (SELECT oid FROM ns)
  UNION SELECT typowner FROM pg_type WHERE typnamespace IN (SELECT oid FROM ns)
  UNION SELECT (aclexplode(typacl)).grantee FROM pg_type WHERE typacl IS NOT NULL AND typnamespace IN (SELECT oid FROM ns)
  UNION SELECT nspowner FROM pg_namespace WHERE oid IN (SELECT oid FROM ns)
  UNION SELECT (aclexplode(nspacl)).grantee FROM pg_namespace WHERE nspacl IS NOT NULL AND oid IN (SELECT oid FROM ns)
  UNION SELECT defaclrole FROM pg_default_acl
  UNION SELECT (aclexplode(defaclacl)).grantee FROM pg_default_acl
),
closure(oid) AS (
  SELECT oid FROM refs WHERE oid <> 0
  UNION SELECT am.roleid FROM pg_auth_members am JOIN closure c ON am.member = c.oid
),
wanted AS (
  SELECT oid, rolname FROM pg_roles
  WHERE oid IN (SELECT oid FROM closure) AND rolname !~ '^pg_'
)
SELECT json_build_object(
  'roles', COALESCE((SELECT json_agg(rolname ORDER BY rolname) FROM wanted), '[]'::json),
  'memberships', COALESCE((
    SELECT json_agg(json_build_object('role', g.rolname, 'member', m.rolname) ORDER BY g.rolname, m.rolname)
    FROM pg_auth_members am JOIN wanted g ON g.oid = am.roleid JOIN wanted m ON m.oid = am.member
  ), '[]'::json),
  'owner', (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database()),
  'grants', COALESCE((
    SELECT json_agg(json_build_object(
      'grantee', CASE WHEN x.grantee = 0 THEN NULL ELSE pg_get_userbyid(x.grantee) END,
      'privilege', x.privilege_type,
      'grantable', x.is_grantable))
    FROM pg_database d, aclexplode(d.datacl) x WHERE d.datname = current_database()
  ), '[]'::json)
)`
  .replace(/\s+/g, ' ')
  .trim();

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/** Parses what `SNAPSHOT_SQL` printed (or a stored copy); refuses anything of another shape. */
export function parseSnapshot(text: string): PermissionSnapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PluginError('dumpFailed', 'The permissions could not be read');
  }
  const data = raw as Record<string, unknown> | null;
  if (
    !data ||
    !isStringArray(data['roles']) ||
    !Array.isArray(data['memberships']) ||
    !Array.isArray(data['grants'])
  ) {
    throw new PluginError('dumpFailed', 'The permissions could not be read');
  }
  const memberships = data['memberships'].map((entry) => {
    const { role, member } = (entry ?? {}) as Record<string, unknown>;
    if (typeof role !== 'string' || typeof member !== 'string') {
      throw new PluginError('dumpFailed', 'The permissions could not be read');
    }
    return { role, member };
  });
  const grants = data['grants'].map((entry) => {
    const { grantee, privilege, grantable } = (entry ?? {}) as Record<
      string,
      unknown
    >;
    if (
      (grantee !== null && typeof grantee !== 'string') ||
      typeof privilege !== 'string' ||
      !DATABASE_PRIVILEGES.has(privilege)
    ) {
      throw new PluginError('dumpFailed', 'The permissions could not be read');
    }
    return {
      grantee: grantee as string | null,
      privilege,
      grantable: !!grantable,
    };
  });
  const owner = typeof data['owner'] === 'string' ? data['owner'] : null;
  return { roles: data['roles'], memberships, owner, grants };
}

/** `CREATE ROLE` for each role to create: no login, no password, no extra rights. */
export function createRoleStatements(roles: readonly string[]): string[] {
  return roles.map((role) => `CREATE ROLE ${quoteIdent(role)} NOLOGIN;`);
}

/** `GRANT group TO member` for every membership whose two roles exist on the target. */
export function membershipStatements(
  memberships: PermissionSnapshot['memberships'],
  available: ReadonlySet<string>,
): string[] {
  return memberships
    .filter((m) => available.has(m.role) && available.has(m.member))
    .map((m) => `GRANT ${quoteIdent(m.role)} TO ${quoteIdent(m.member)};`);
}

/** Owner and privileges of the database itself, under the name it has on the target. */
export function databaseStatements(
  database: string,
  snapshot: PermissionSnapshot,
  available: ReadonlySet<string>,
): string[] {
  const db = quoteIdent(database);
  const statements: string[] = [];
  if (snapshot.owner && available.has(snapshot.owner)) {
    statements.push(
      `ALTER DATABASE ${db} OWNER TO ${quoteIdent(snapshot.owner)};`,
    );
  }
  const grants = snapshot.grants.filter(
    (g) => g.grantee === null || available.has(g.grantee),
  );
  if (snapshot.grants.length > 0) {
    // The source restricted who may use the database; a fresh database starts with PUBLIC rights.
    statements.push(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC;`);
  }
  for (const grant of grants) {
    const to = grant.grantee === null ? 'PUBLIC' : quoteIdent(grant.grantee);
    statements.push(
      `GRANT ${grant.privilege} ON DATABASE ${db} TO ${to}${grant.grantable ? ' WITH GRANT OPTION' : ''};`,
    );
  }
  return statements;
}
