import { AuthOptions } from "next-auth";
import GoogleProvider from "next-auth/providers/google";
import CredentialsProvider from "next-auth/providers/credentials";
import bcrypt from "bcryptjs";
import dbConnect from "@/lib/db";
import User from "@/models/User";
import { isSupportedLanguage } from "@/lib/client-language";

export const authOptions: AuthOptions = {
  session: {
    strategy: "jwt",
  },
  pages: {
    signIn: "/login",
  },
  providers: [
    GoogleProvider({
      clientId: process.env.GOOGLE_CLIENT_ID || "",
      clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
    }),
    CredentialsProvider({
      name: "credentials",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.password) {
          return null;
        }

        await dbConnect();

        const user = await User.findOne({ email: credentials.email.toLowerCase().trim() });
        if (!user || !user.passwordHash) {
          return null;
        }

        if (user.isSuspended || user.status === "suspended") {
          return null;
        }

        const isPasswordValid = await bcrypt.compare(credentials.password, user.passwordHash);
        if (!isPasswordValid) {
          return null;
        }

        return {
          id: user._id.toString(),
          name: user.name,
          email: user.email,
          language: user.preferences?.language || "en",
          accountType: user.accountType || "individual",
          timezone: user.preferences?.timezone || "UTC",
        };
      },
    }),
  ],
  callbacks: {
    async signIn({ user, account, profile }) {
      if (account?.provider === "google") {
        const normalizedEmail = user.email?.toLowerCase().trim();
        const isEmailVerifiedByGoogle = Boolean(
          (profile as { email_verified?: boolean } | undefined)?.email_verified
        );
        if (!normalizedEmail || !isEmailVerifiedByGoogle) {
          return false;
        }

        await dbConnect();

        let dbUser = await User.findOne({ email: normalizedEmail });
        if (dbUser && (dbUser.isSuspended || dbUser.status === "suspended")) {
          return false;
        }

        if (!dbUser) {
          dbUser = await User.create({
            email: normalizedEmail,
            name: user.name || "User",
            avatarUrl: user.image,
            provider: "google",
            emailVerified: new Date(),
            accountType: "individual", // default for google signup
          });

          // Provision personal workspace for Google signup
          try {
            const { default: Workspace } = await import("@/models/Workspace");
            const { default: WorkspaceMembership } = await import("@/models/WorkspaceMembership");
            const personalWorkspace = await Workspace.create({
              name: "Personal Workspace",
              type: "personal",
              ownerId: dbUser._id,
            });
            await WorkspaceMembership.create({
              workspaceId: personalWorkspace._id,
              userId: dbUser._id,
              role: "owner",
            });
          } catch (e) {
            console.error("Google signin workspace creation failed", e);
          }
        } else {
          // Google OAuth verified this email. Ensure emailVerified and provider reflect Google login.
          let updated = false;

          if (!dbUser.emailVerified) {
            dbUser.emailVerified = new Date();
            updated = true;
          }

          if (!dbUser.provider) {
            dbUser.provider = "google";
            updated = true;
          } else if (!dbUser.provider.includes("google")) {
            dbUser.provider = `${dbUser.provider},google`;
            updated = true;
          }

          if (user.image && !dbUser.avatarUrl) {
            dbUser.avatarUrl = user.image;
            updated = true;
          }

          if (updated) {
            await dbUser.save();
          }
        }

        user.id = dbUser._id.toString();
        user.name = dbUser.name;
        user.image = dbUser.avatarUrl;
        user.language = dbUser.preferences?.language || "en";
        user.accountType = dbUser.accountType || "individual";
        user.timezone = dbUser.preferences?.timezone || "UTC";
        return true;
      }
      return true; // allow credentials signin
    },
    async jwt({ token, user, trigger, session }) {
      if (user) {
        token.id = user.id;
        token.name = user.name;
        token.image = user.image;
        token.language = user.language;
        token.accountType = user.accountType;
        token.timezone = user.timezone;
      }
      if (trigger === "update" && typeof session?.name === "string" && session.name.trim()) {
        token.name = session.name.trim().slice(0, 120);
      }
      if (trigger === "update" && typeof session?.image === "string") {
        token.image = session.image;
      }
      if (trigger === "update" && isSupportedLanguage(session?.language)) {
        token.language = session.language;
      }
      if (trigger === "update" && typeof session?.timezone === "string" && session.timezone.trim().length <= 64) {
        try {
          Intl.DateTimeFormat(undefined, { timeZone: session.timezone.trim() });
          token.timezone = session.timezone.trim();
        } catch {
          // Ignore invalid timezone updates
        }
      }
      return token;
    },
    async session({ session, token }) {
      if (token && session.user) {
        session.user.id = token.id as string;
        if (token.name) session.user.name = token.name as string;
        if (token.image) session.user.image = token.image as string;
        session.user.language = token.language;
        session.user.accountType = token.accountType;
        session.user.timezone = token.timezone;
      }
      return session;
    },
  },
  secret: process.env.NEXTAUTH_SECRET,
};
