import {
  createRoleStatements,
  databaseStatements,
  membershipStatements,
  parseSnapshot,
} from './permissions';

const snapshot = {
  roles: ['api', 'readers'],
  memberships: [{ role: 'readers', member: 'api' }],
  owner: 'api',
  grants: [
    { grantee: 'api', privilege: 'CONNECT', grantable: false },
    { grantee: null, privilege: 'TEMPORARY', grantable: false },
    { grantee: 'readers', privilege: 'CREATE', grantable: true },
  ],
};

describe('permissions', () => {
  it('creates roles without login and quotes their names', () => {
    expect(createRoleStatements(['api', 'we"ird'])).toEqual([
      'CREATE ROLE "api" NOLOGIN;',
      'CREATE ROLE "we""ird" NOLOGIN;',
    ]);
  });

  it('restores only memberships whose two roles exist', () => {
    expect(
      membershipStatements(snapshot.memberships, new Set(['api', 'readers'])),
    ).toEqual(['GRANT "readers" TO "api";']);
    expect(
      membershipStatements(snapshot.memberships, new Set(['api'])),
    ).toEqual([]);
  });

  it('writes owner and grants of the database under the target name', () => {
    expect(
      databaseStatements('shop_copy', snapshot, new Set(['api', 'readers'])),
    ).toEqual([
      'ALTER DATABASE "shop_copy" OWNER TO "api";',
      'REVOKE ALL ON DATABASE "shop_copy" FROM PUBLIC;',
      'GRANT CONNECT ON DATABASE "shop_copy" TO "api";',
      'GRANT TEMPORARY ON DATABASE "shop_copy" TO PUBLIC;',
      'GRANT CREATE ON DATABASE "shop_copy" TO "readers" WITH GRANT OPTION;',
    ]);
  });

  it('skips what names a role that is not there', () => {
    const statements = databaseStatements('shop', snapshot, new Set(['api']));
    expect(statements.join('\n')).not.toContain('readers');
    expect(statements.join('\n')).toContain('OWNER TO "api"');
  });

  it('refuses a snapshot of another shape or with an unknown privilege', () => {
    expect(() => parseSnapshot('nope')).toThrow(/could not be read/);
    expect(() =>
      parseSnapshot('{"roles":[1],"memberships":[],"grants":[]}'),
    ).toThrow();
    expect(() =>
      parseSnapshot(
        JSON.stringify({
          ...snapshot,
          grants: [{ grantee: null, privilege: 'ALL; DROP', grantable: false }],
        }),
      ),
    ).toThrow(/could not be read/);
    expect(parseSnapshot(JSON.stringify(snapshot))).toEqual(snapshot);
  });
});
