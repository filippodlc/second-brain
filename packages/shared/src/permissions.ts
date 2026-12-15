import { z } from "zod";

/** Livelli di permesso, in ordine crescente: ogni livello include quelli inferiori. */
export const PERMISSION_LEVELS = ["read", "write", "admin"] as const;
export const permissionSchema = z.enum(PERMISSION_LEVELS);
export type Permission = z.infer<typeof permissionSchema>;

export function permissionRank(p: Permission): number {
  return PERMISSION_LEVELS.indexOf(p);
}

/** true se il livello `granted` include il livello `required`. */
export function permissionIncludes(granted: Permission, required: Permission): boolean {
  return permissionRank(granted) >= permissionRank(required);
}

export const ORG_ROLES = ["owner", "admin", "member"] as const;
export const orgRoleSchema = z.enum(ORG_ROLES);
export type OrgRole = z.infer<typeof orgRoleSchema>;

export const PRINCIPAL_TYPES = ["user", "group"] as const;
export const principalTypeSchema = z.enum(PRINCIPAL_TYPES);
export type PrincipalType = z.infer<typeof principalTypeSchema>;

export const RESOURCE_TYPES = ["space", "folder", "document"] as const;
export const resourceTypeSchema = z.enum(RESOURCE_TYPES);
export type ResourceType = z.infer<typeof resourceTypeSchema>;

export const ACL_EFFECTS = ["allow", "deny"] as const;
export const aclEffectSchema = z.enum(ACL_EFFECTS);
export type AclEffect = z.infer<typeof aclEffectSchema>;

export const SPACE_VISIBILITIES = ["private", "organization"] as const;
export const spaceVisibilitySchema = z.enum(SPACE_VISIBILITIES);
export type SpaceVisibility = z.infer<typeof spaceVisibilitySchema>;
