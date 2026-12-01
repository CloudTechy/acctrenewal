# ===================================
# Stage 1: Dependencies Installation
# ===================================
FROM node:22-alpine AS deps
WORKDIR /app

# Install system dependencies for native modules
RUN apk add --no-cache libc6-compat

# Copy package files
COPY package.json package-lock.json* ./

# Install ALL dependencies once (needed for the build stage). `npm ci`
# installs exactly the lockfile -- no silent resolution changes.
RUN npm ci && npm cache clean --force

# ===================================
# Stage 2: Build Stage
# ===================================
FROM node:22-alpine AS builder
WORKDIR /app

# Copy node_modules from deps stage (fast)
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Build-time configuration: PUBLIC values only. NEXT_PUBLIC_* are inlined
# into the client bundle, so they must be known at build time.
#
# NEVER add a server secret (PAYSTACK_SECRET_KEY, SUPABASE_SERVICE_ROLE_KEY,
# passwords) as an ARG or ENV here: build args are recorded in the image's
# layer history, and this image is published publicly on Docker Hub
# (TPD-1902). Server secrets are supplied at runtime via env_file only.
ARG NEXT_PUBLIC_SUPABASE_URL=https://dummy.supabase.co
ARG NEXT_PUBLIC_SUPABASE_ANON_KEY=dummy_anon_key
ARG SUPABASE_URL=https://dummy.supabase.co
ARG SUPABASE_ANON_KEY=dummy_anon_key
ARG NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY=pk_test_invalid_key

# Environment variables for build
ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production
ENV NEXT_PUBLIC_SUPABASE_URL=${NEXT_PUBLIC_SUPABASE_URL}
ENV NEXT_PUBLIC_SUPABASE_ANON_KEY=${NEXT_PUBLIC_SUPABASE_ANON_KEY}
ENV SUPABASE_URL=${SUPABASE_URL}
ENV SUPABASE_ANON_KEY=${SUPABASE_ANON_KEY}
ENV NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY=${NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY}

# Build the Next.js application. Server-only modules may read their secrets
# while pages are collected, so give them obvious non-secret placeholders,
# scoped to this one command; the real values arrive at runtime.
RUN SUPABASE_SERVICE_ROLE_KEY=build-time-placeholder \
    PAYSTACK_SECRET_KEY=sk_build_time_placeholder \
    npm run build

# ===================================
# Stage 3: Production Runner
# ===================================
FROM node:22-alpine AS runner
WORKDIR /app

# Public key only; PAYSTACK_SECRET_KEY and every other server secret come
# from the container's runtime environment (docker-compose env_file).
ARG NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY=${NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY}

# Create non-root user for security
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

# Copy standalone build from builder
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static

RUN chown -R nextjs:nodejs /app
USER nextjs

EXPOSE 3000
ENV HOSTNAME="0.0.0.0"
ENV PORT=3000

# Improved health check using the route created below
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "require('http').get('http://localhost:3000/api/health', (r) => {process.exit(r.statusCode === 200 ? 0 : 1)})"

CMD ["node", "server.js"]