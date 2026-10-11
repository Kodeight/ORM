/**
 * @file apiClient.ts
 * Type-safe API client for ODAK Rattrapage.
 * Handles communication with secure server-side authentication and data persistence routes.
 * Always includes credentials (cookies) in requests.
 */

import { AppDataPayload } from '../server/dataStore';
import { AuthenticatedUser } from '../server/auth';

export interface AuthStatusResponse {
  configured: boolean;
  setupRequired: boolean;
  adminEmail: string;
  adminName: string;
  message: string;
}

export interface LoginResponse {
  success: boolean;
  user?: AuthenticatedUser;
  error?: string;
  message?: string;
}

export interface MeResponse {
  authenticated: boolean;
  user: AuthenticatedUser | null;
}

export class ApiClient {
  /**
   * Check if administrator has been provisioned
   */
  static async getAuthStatus(): Promise<AuthStatusResponse> {
    const res = await fetch('/api/auth/status');
    if (!res.ok) {
      throw new Error('Impossible de contacter le serveur d’authentification.');
    }
    return res.json();
  }

  /**
   * Initialize administrator credentials during initial setup
   */
  static async provisionAdmin(password: string): Promise<{ success: boolean; message: string }> {
    const res = await fetch('/api/auth/provision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.message || 'Échec de l’initialisation de l’administrateur.');
    }
    return data;
  }

  /**
   * Authenticate with email and password
   */
  static async login(email: string, password: string): Promise<LoginResponse> {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ email, password }),
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.message || 'Échec de la connexion.');
    }
    return data;
  }

  /**
   * Validate current session cookie
   */
  static async getCurrentUser(): Promise<MeResponse> {
    try {
      const res = await fetch('/api/auth/me', {
        credentials: 'include',
      });
      if (!res.ok) {
        return { authenticated: false, user: null };
      }
      return res.json();
    } catch {
      return { authenticated: false, user: null };
    }
  }

  /**
   * Invalidate session and logout
   */
  static async logout(): Promise<void> {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'include',
      });
    } catch (err) {
      console.error('Logout error:', err);
    }
  }

  /**
   * Retrieve real persisted records from server
   */
  static async getAppData(): Promise<AppDataPayload> {
    const res = await fetch('/api/data', {
      credentials: 'include',
    });

    if (res.status === 401) {
      throw new Error('UNAUTHORIZED');
    }

    if (!res.ok) {
      throw new Error('Échec du chargement des données.');
    }

    return res.json();
  }

  /**
   * Save records back to server persistence
   */
  static async saveAppData(data: Partial<AppDataPayload>): Promise<void> {
    const res = await fetch('/api/data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(data),
    });

    if (res.status === 401) {
      throw new Error('UNAUTHORIZED');
    }

    if (!res.ok) {
      throw new Error('Échec de l’enregistrement des données.');
    }
  }

  /**
   * Explicit development action: load test fixtures
   */
  static async loadDevFixture(): Promise<AppDataPayload> {
    const res = await fetch('/api/dev/load-fixture', {
      method: 'POST',
      credentials: 'include',
    });

    if (!res.ok) {
      throw new Error('Échec du chargement des fixtures de développement.');
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * Explicit action: reset all records back to empty state
   */
  static async clearAllData(): Promise<AppDataPayload> {
    const res = await fetch('/api/dev/clear-data', {
      method: 'POST',
      credentials: 'include',
    });

    if (!res.ok) {
      throw new Error('Échec de la réinitialisation des données.');
    }

    const json = await res.json();
    return json.data;
  }
}
