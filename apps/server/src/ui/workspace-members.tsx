import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import { Radio } from '@cloudflare/kumo/components/radio';
import { Select } from '@cloudflare/kumo/components/select';
import { Table } from '@cloudflare/kumo/components/table';
import { PlusIcon, TrashIcon } from '@phosphor-icons/react';

import { DashboardError } from '@/ui/dashboard';
import { formatCount } from '@/ui/format';
import { apiFetch } from '@/ui/query-request';
import { SettingsDialog } from '@/ui/workspace-settings';
import {
  workspaceInvitationsQueryOptions,
  workspaceMembersQueryOptions,
  type WorkspaceInvitation,
  type WorkspaceMember,
} from '@/ui/query-options';

type MemberRole = 'member' | 'admin';

export function WorkspaceMembers({
  workspaceId,
  currentRole,
  currentEmail,
}: {
  workspaceId: string;
  currentRole: string;
  currentEmail?: string;
}) {
  const queryClient = useQueryClient();
  const [showInvite, setShowInvite] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<WorkspaceMember | null>(null);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<MemberRole>('member');
  const canManage = currentRole === 'owner' || currentRole === 'admin';
  const members = useQuery({
    ...workspaceMembersQueryOptions(workspaceId),
    enabled: Boolean(workspaceId),
  });
  const invitations = useQuery({
    ...workspaceInvitationsQueryOptions(workspaceId),
    enabled: Boolean(workspaceId),
  });
  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: workspaceMembersQueryOptions(workspaceId).queryKey,
      }),
      queryClient.invalidateQueries({
        queryKey: workspaceInvitationsQueryOptions(workspaceId).queryKey,
      }),
    ]);
  };
  const invite = useMutation({
    mutationFn: ({
      resend = false,
      targetEmail = email,
      targetRole = role,
    }: { resend?: boolean; targetEmail?: string; targetRole?: string } = {}) =>
      apiFetch('/api/auth/organization/invite-member', {
        method: 'POST',
        body: JSON.stringify({
          email: targetEmail.trim().toLowerCase(),
          role: targetRole,
          organizationId: workspaceId,
          resend,
        }),
      }),
    onSuccess: async () => {
      setEmail('');
      setShowInvite(false);
      await refresh();
    },
  });
  const cancelInvitation = useMutation({
    mutationFn: (invitationId: string) =>
      apiFetch('/api/auth/organization/cancel-invitation', {
        method: 'POST',
        body: JSON.stringify({ invitationId }),
      }),
    onSuccess: refresh,
  });
  const updateRole = useMutation({
    mutationFn: ({ memberId, nextRole }: { memberId: string; nextRole: string }) =>
      apiFetch('/api/auth/organization/update-member-role', {
        method: 'POST',
        body: JSON.stringify({ memberId, role: nextRole, organizationId: workspaceId }),
      }),
    onSuccess: refresh,
  });
  const removeMember = useMutation({
    mutationFn: (member: WorkspaceMember) =>
      apiFetch('/api/auth/organization/remove-member', {
        method: 'POST',
        body: JSON.stringify({ memberIdOrEmail: member.id, organizationId: workspaceId }),
      }),
    onSuccess: async () => {
      setRemoveTarget(null);
      await refresh();
    },
  });
  const pendingInvitations = (invitations.data ?? []).filter((item) => item.status === 'pending');

  return (
    <div className="settings-dashboard workspace-members-settings">
      <LayerCard className="arcops-members-card" render={<section />}>
        <header className="arcops-members-card-head">
          <div>
            <h2>Workspace members</h2>
            <p>Roles apply to every product in this workspace.</p>
          </div>
          <div className="arcops-members-card-actions">
            {members.data && (
              <Badge variant="neutral">{formatCount(members.data.total)} members</Badge>
            )}
            {canManage && (
              <Button
                variant="primary"
                icon={PlusIcon}
                type="button"
                onClick={() => setShowInvite(true)}
              >
                Invite member
              </Button>
            )}
          </div>
        </header>

        {!canManage && (
          <div className="arcops-members-access-note" role="status">
            Only workspace owners and admins can invite members or change roles.
          </div>
        )}
        {members.isPending && <div className="state arcops-members-state">Loading members…</div>}
        {members.isError && (
          <div className="arcops-members-state">
            <DashboardError
              title="Members are unavailable"
              error={members.error}
              onRetry={() => void members.refetch()}
            />
          </div>
        )}
        {(updateRole.isError || removeMember.isError) && (
          <div className="form-error arcops-members-action-error">
            {updateRole.error?.message || removeMember.error?.message}
          </div>
        )}
        {members.data && (
          <div className="arcops-members-table">
            <Table aria-label="Workspace members">
              <Table.Header>
                <Table.Row>
                  <Table.Head>Member</Table.Head>
                  <Table.Head>Role</Table.Head>
                  <Table.Head>Joined</Table.Head>
                  <Table.Head>
                    <span className="visually-hidden">Actions</span>
                  </Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {members.data.members.map((member) => {
                  const isSelf = member.user.email === currentEmail;
                  const displayName = member.user.name?.trim();
                  return (
                    <Table.Row key={member.id}>
                      <Table.Cell>
                        <MemberIdentity member={member} displayName={displayName} isSelf={isSelf} />
                      </Table.Cell>
                      <Table.Cell>
                        {canManage && member.role !== 'owner' && !isSelf ? (
                          <Select<MemberRole>
                            className="member-role-menu"
                            value={member.role === 'admin' ? 'admin' : 'member'}
                            items={[
                              { value: 'member', label: 'Member' },
                              { value: 'admin', label: 'Admin' },
                            ]}
                            aria-label={`Role for ${member.user.email}`}
                            size="sm"
                            loading={
                              updateRole.isPending && updateRole.variables?.memberId === member.id
                            }
                            onValueChange={(nextRole) => {
                              if (nextRole) updateRole.mutate({ memberId: member.id, nextRole });
                            }}
                          />
                        ) : (
                          <Badge variant="neutral">{roleLabel(member.role)}</Badge>
                        )}
                      </Table.Cell>
                      <Table.Cell>
                        <span className="arcops-member-date">{formatDate(member.createdAt)}</span>
                      </Table.Cell>
                      <Table.Cell>
                        {canManage && member.role !== 'owner' && !isSelf && (
                          <Button
                            variant="ghost"
                            shape="square"
                            size="sm"
                            icon={TrashIcon}
                            type="button"
                            aria-label={`Remove ${member.user.email}`}
                            disabled={removeMember.isPending}
                            onClick={() => setRemoveTarget(member)}
                          />
                        )}
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table>
          </div>
        )}
      </LayerCard>

      {invitations.isError && (
        <div className="dashboard-diagnostic" role="status">
          <strong>Pending invitations are unavailable.</strong>
          <span>{invitations.error.message}</span>
        </div>
      )}

      {pendingInvitations.length > 0 && (
        <LayerCard className="arcops-members-card" render={<section />}>
          <header className="arcops-members-card-head">
            <div>
              <h2>Pending invitations</h2>
              <p>Invitations expire after seven days.</p>
            </div>
            <Badge variant="neutral">{formatCount(pendingInvitations.length)} pending</Badge>
          </header>
          <div className="arcops-members-table">
            <Table aria-label="Pending workspace invitations">
              <Table.Header>
                <Table.Row>
                  <Table.Head>Invitee</Table.Head>
                  <Table.Head>Role</Table.Head>
                  <Table.Head>Expires</Table.Head>
                  <Table.Head>
                    <span className="visually-hidden">Actions</span>
                  </Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {pendingInvitations.map((invitation) => (
                  <InvitationRow
                    invitation={invitation}
                    canManage={canManage}
                    busy={invite.isPending || cancelInvitation.isPending}
                    onResend={() =>
                      invite.mutate({
                        resend: true,
                        targetEmail: invitation.email,
                        targetRole: invitation.role,
                      })
                    }
                    onCancel={() => cancelInvitation.mutate(invitation.id)}
                    key={invitation.id}
                  />
                ))}
              </Table.Body>
            </Table>
          </div>
          {(invite.isError || cancelInvitation.isError) && (
            <div className="form-error arcops-members-action-error">
              {invite.error?.message || cancelInvitation.error?.message}
            </div>
          )}
        </LayerCard>
      )}

      {showInvite && (
        <SettingsDialog
          title="Invite member"
          onClose={() => !invite.isPending && setShowInvite(false)}
        >
          <form
            className="settings-dialog-form"
            onSubmit={(event) => {
              event.preventDefault();
              invite.mutate({});
            }}
          >
            <Input
              id="member-email"
              label="Email address"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="member@example.com"
              autoFocus
              required
            />
            <Radio.Group<MemberRole>
              className="arcops-member-role-options"
              legend="Role"
              appearance="card"
              value={role}
              onValueChange={setRole}
            >
              <Radio.Item<MemberRole>
                value="member"
                label="Member"
                description="Read-only access across workspace products"
              />
              <Radio.Item<MemberRole>
                value="admin"
                label="Admin"
                description="Manage products, reply to inbox, configure integrations, and create agent keys"
              />
            </Radio.Group>
            {invite.isError && <div className="form-error">{invite.error.message}</div>}
            <div className="settings-dialog-actions">
              <Button
                variant="secondary"
                type="button"
                onClick={() => setShowInvite(false)}
                disabled={invite.isPending}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                type="submit"
                loading={invite.isPending}
                disabled={!email.trim() || invite.isPending}
              >
                Send invitation
              </Button>
            </div>
          </form>
        </SettingsDialog>
      )}

      {removeTarget && (
        <SettingsDialog
          title="Remove member"
          onClose={() => !removeMember.isPending && setRemoveTarget(null)}
        >
          <div className="settings-confirm">
            <p>
              <strong>{removeTarget.user.email}</strong> will lose access to every product in this
              workspace.
            </p>
            {removeMember.isError && <div className="form-error">{removeMember.error.message}</div>}
            <div className="settings-dialog-actions">
              <Button
                variant="secondary"
                type="button"
                onClick={() => setRemoveTarget(null)}
                disabled={removeMember.isPending}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                type="button"
                loading={removeMember.isPending}
                onClick={() => removeMember.mutate(removeTarget)}
                disabled={removeMember.isPending}
              >
                Remove member
              </Button>
            </div>
          </div>
        </SettingsDialog>
      )}
    </div>
  );
}

function MemberIdentity({
  member,
  displayName,
  isSelf,
}: {
  member: WorkspaceMember;
  displayName?: string;
  isSelf: boolean;
}) {
  return (
    <div className="arcops-member-identity">
      {member.user.image ? (
        <img className="arcops-member-avatar" src={member.user.image} alt="" />
      ) : (
        <span className="arcops-member-avatar arcops-member-avatar-fallback" aria-hidden="true">
          {initials(member.user.name || member.user.email)}
        </span>
      )}
      <div>
        <span className="arcops-member-name">
          <strong>{displayName || member.user.email}</strong>
          {isSelf && <Badge variant="neutral">You</Badge>}
        </span>
        {displayName && <small>{member.user.email}</small>}
      </div>
    </div>
  );
}

function InvitationRow({
  invitation,
  canManage,
  busy,
  onResend,
  onCancel,
}: {
  invitation: WorkspaceInvitation;
  canManage: boolean;
  busy: boolean;
  onResend: () => void;
  onCancel: () => void;
}) {
  return (
    <Table.Row>
      <Table.Cell>
        <div className="arcops-member-identity">
          <span className="arcops-member-avatar arcops-member-avatar-pending" aria-hidden="true">
            {initials(invitation.email)}
          </span>
          <div>
            <strong>{invitation.email}</strong>
            <small>Awaiting acceptance</small>
          </div>
        </div>
      </Table.Cell>
      <Table.Cell>
        <Badge variant="neutral">{roleLabel(invitation.role)}</Badge>
      </Table.Cell>
      <Table.Cell>
        <span className="arcops-member-date">{formatDate(invitation.expiresAt)}</span>
      </Table.Cell>
      <Table.Cell>
        {canManage && (
          <div className="arcops-member-row-actions">
            <Button variant="ghost" size="sm" type="button" disabled={busy} onClick={onResend}>
              Resend
            </Button>
            <Button
              variant="destructive"
              size="sm"
              type="button"
              disabled={busy}
              onClick={onCancel}
            >
              Cancel
            </Button>
          </div>
        )}
      </Table.Cell>
    </Table.Row>
  );
}

function roleLabel(role: string): string {
  return role.charAt(0).toUpperCase() + role.slice(1);
}

function formatDate(value: string): string {
  return new Date(value).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function initials(value: string): string {
  return value
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .map((part) => part[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
}
