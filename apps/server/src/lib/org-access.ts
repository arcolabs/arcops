import { createAccessControl } from 'better-auth/plugins/access';
import {
  adminAc,
  defaultStatements,
  memberAc,
  ownerAc,
} from 'better-auth/plugins/organization/access';

export const organizationAccessControl = createAccessControl({
  ...defaultStatements,
  apiKey: ['create', 'read', 'delete'],
});

export const organizationRoles = {
  owner: organizationAccessControl.newRole({
    ...ownerAc.statements,
    apiKey: ['create', 'read', 'delete'],
  }),
  admin: organizationAccessControl.newRole({
    ...adminAc.statements,
    apiKey: ['create', 'read', 'delete'],
  }),
  member: organizationAccessControl.newRole({
    ...memberAc.statements,
    apiKey: ['create'],
  }),
};
