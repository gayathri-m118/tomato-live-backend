export type Role = "customer" | "restaurant" | "rider" | "admin";
export interface AuthUser { id: string; role: Role; }
export interface Location { lat: number; lng: number; }