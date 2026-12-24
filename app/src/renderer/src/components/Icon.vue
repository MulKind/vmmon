<script setup lang="ts">
import { computed, type Component } from 'vue'
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpCircle,
  BarChart3,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Command,
  Copy,
  CreditCard,
  Download,
  ExternalLink,
  FolderOpen,
  Gauge,
  Gift,
  Globe,
  Info,
  Lock,
  Monitor,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  ShieldCheck,
  Square,
  Target,
  Terminal,
  Trash2,
  Upload,
  Wallet,
  Wrench,
  X,
  Zap
} from 'lucide-vue-next'

const ICON_MAP = {
  activity: Activity,
  alert: AlertTriangle,
  'arrow-down': ArrowDown,
  'arrow-left': ArrowLeft,
  'arrow-right': ArrowRight,
  'arrow-up': ArrowUp,
  'arrow-up-circle': ArrowUpCircle,
  'bar-chart': BarChart3,
  bell: Bell,
  check: Check,
  'chevron-down': ChevronDown,
  'chevron-right': ChevronRight,
  clock: Clock,
  command: Command,
  copy: Copy,
  'credit-card': CreditCard,
  download: Download,
  'external-link': ExternalLink,
  'folder-open': FolderOpen,
  gauge: Gauge,
  gift: Gift,
  globe: Globe,
  info: Info,
  lock: Lock,
  monitor: Monitor,
  more: MoreHorizontal,
  'panel-left-close': PanelLeftClose,
  'panel-left-open': PanelLeftOpen,
  pause: Pause,
  pencil: Pencil,
  play: Play,
  plus: Plus,
  refresh: RefreshCw,
  search: Search,
  server: Server,
  settings: Settings,
  shield: ShieldCheck,
  square: Square,
  target: Target,
  terminal: Terminal,
  trash: Trash2,
  upload: Upload,
  wallet: Wallet,
  wrench: Wrench,
  x: X,
  zap: Zap
} as const satisfies Record<string, Component>

export type IconName = keyof typeof ICON_MAP

const props = withDefaults(
  defineProps<{
    name: IconName
    size?: number
    strokeWidth?: number
  }>(),
  {
    size: 15,
    strokeWidth: 1.9
  }
)

const comp = computed(() => ICON_MAP[props.name])
</script>

<template>
  <component :is="comp" :size="size" :stroke-width="strokeWidth" class="ui-icon" aria-hidden="true" />
</template>

<style scoped>
.ui-icon {
  display: inline-block;
  flex-shrink: 0;
  vertical-align: middle;
}
</style>
