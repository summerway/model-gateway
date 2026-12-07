// Default provider driver registry assembly.
//
// Statically imports ONLY ./registry.js, ./contract.js, and the seven
// ./<driver>/manifest.js modules. Quota and other capability modules stay
// behind createDriverRegistry's lazy loaders, so importing this module never
// evaluates any driver capability implementation and never crosses into the
// gateway/ops/monitor/admin layers.

import { REQUIRED_CAPABILITY_SLOTS, validateManifest, resolveProviderPlan, validateQuotaModule, validateActivationModule, validateTransportModule, validateDiscoveryModule, validateObservedModule } from './contract.js';
import { createDriverRegistry } from './registry.js';
import glm from './glm/manifest.js';
import deepseek from './deepseek/manifest.js';
import openai from './openai/manifest.js';
import codex from './codex/manifest.js';
import claude from './claude/manifest.js';
import dashscope from './dashscope/manifest.js';
import gemini from './gemini/manifest.js';

export const defaultRegistry = createDriverRegistry([glm, deepseek, openai, codex, claude, dashscope, gemini]);

export const getManifest = defaultRegistry.getManifest;
export const requireManifest = defaultRegistry.requireManifest;
export const hasDriver = defaultRegistry.hasDriver;
export const listManifests = defaultRegistry.listManifests;
export const driverNames = defaultRegistry.driverNames;
export const loadQuotaDriver = defaultRegistry.loadQuotaDriver;
export const loadActivationDriver = defaultRegistry.loadActivationDriver;
export const loadTransportDriver = defaultRegistry.loadTransportDriver;
export const loadDiscoveryDriver = defaultRegistry.loadDiscoveryDriver;
export const loadObservedDriver = defaultRegistry.loadObservedDriver;
export const loadCapability = defaultRegistry.loadCapability;

export { REQUIRED_CAPABILITY_SLOTS, validateManifest, resolveProviderPlan, validateQuotaModule, validateActivationModule, validateTransportModule, validateDiscoveryModule, validateObservedModule };
