<script setup lang="ts">
import { z } from 'zod'
import { v4 as uuidv4 } from 'uuid'
import type { FormSubmitEvent } from '#ui/types'
import type { ExpenseRecord } from '~/stores/expenses'
import type { ExpenseLocationSuggestion } from '~/composables/useExpenseLocation'
import { utcToLocalInput, localInputToUtc } from '~/utils/datetime'
import {
  compressImageToDataUrl, processDocumentFile, fileToDataUrl, isImageFile,
  TicketProcessingError, MAX_TICKET_BYTES
} from '~/utils/ticket'
import { recognizeImages, parseReceiptText } from '~/utils/ocr'
import { analyzeReceiptWithOpenAi } from '~/utils/openAiReceipt'
import { renderPdfToImages } from '~/utils/pdf'
import { EXPENSE_CATEGORIES, resolveExpenseCategory, type ExpenseCategory } from '~/utils/expenseCategories'
import {
  DEFAULT_SPLIT_COUNT,
  MIN_SPLIT_COUNT,
  SPLIT_COUNT_PRESETS,
  calculateSplitAmount,
  getExpenseSplitInfo,
  isValidSplitCount,
  resolveExpenseSplit
} from '~/utils/expenseSplit'

const props = withDefaults(defineProps<{
  initialData?: ExpenseRecord | null
}>(), {
  initialData: null
})

const emit = defineEmits<{
  (e: 'saved', expense: ExpenseRecord): void
}>()

const toast = useToast()
const expenseStore = useExpenseStore()
const settingsStore = useSettingsStore()
const { t, locale } = useI18n()
const { detectCurrentLocation, getLocationSuggestions, selectLocationSuggestion } = useExpenseLocation()

const formatCurrency = (value: number) =>
  new Intl.NumberFormat(locale.value, { style: 'currency', currency: 'EUR' }).format(value || 0)

const isEditing = computed(() => Boolean(props.initialData))
const isLoading = ref(false)

// `dateTime` holds a local datetime-local value (YYYY-MM-DDTHH:mm). We convert
// to/from UTC when loading and saving so the stored timestamp is always UTC.
const state = reactive({
  description: '',
  dateTime: '',
  amount: undefined as number | undefined,
  isSplit: false,
  splitCount: DEFAULT_SPLIT_COUNT as number | undefined,
  ticket: undefined as string | undefined,
  ticketId: undefined as string | undefined,
  ticketName: undefined as string | undefined,
  ticketType: undefined as string | undefined,
  ticketSize: undefined as number | undefined,
  // No category is preselected for new expenses. Receipt AI or the user sets it.
  category: undefined as ExpenseCategory | undefined,
  locationLabel: '',
  location: undefined as ExpenseRecord['location']
})
const locationSuggestions = ref<ExpenseLocationSuggestion[]>([])
const locationSuggestionsElement = ref<HTMLElement | null>(null)
const isLocationInputFocused = ref(false)
const isLocationSearchLoading = ref(false)
const hasLocationSearchError = ref(false)
let locationSearchTimer: ReturnType<typeof setTimeout> | undefined
let locationSearchId = 0
const isDetectingLocation = ref(false)

const setLocation = (location: ExpenseRecord['location']) => {
  state.location = location
  state.locationLabel = location?.label || ''
}

watch(() => state.locationLabel, (label) => {
  clearTimeout(locationSearchTimer)
  const searchId = ++locationSearchId
  isLocationSearchLoading.value = false
  hasLocationSearchError.value = false
  if (!label.trim()) {
    state.location = undefined
    locationSuggestions.value = []
    return
  }
  if (state.location?.label !== label) {
    state.location = { label: label.trim() }
  }
  const query = label.trim()
  if (query.length < 2 || !isLocationInputFocused.value) {
    locationSuggestions.value = []
    return
  }
  locationSearchTimer = setTimeout(async () => {
    isLocationSearchLoading.value = true
    hasLocationSearchError.value = false
    try {
      const suggestions = await getLocationSuggestions(query)
      if (searchId === locationSearchId) {
        locationSuggestions.value = suggestions
        await nextTick()
        locationSuggestionsElement.value?.scrollIntoView({ block: 'nearest' })
      }
    } catch {
      if (searchId === locationSearchId) {
        locationSuggestions.value = []
        hasLocationSearchError.value = true
      }
    } finally {
      if (searchId === locationSearchId) isLocationSearchLoading.value = false
    }
  }, 250)
})

onUnmounted(() => clearTimeout(locationSearchTimer))

const selectLocation = async (suggestion: ExpenseLocationSuggestion) => {
  locationSuggestions.value = []
  isLocationInputFocused.value = false
  try {
    setLocation(await selectLocationSuggestion(suggestion))
  } catch {
    setLocation({ label: suggestion.mainText })
  }
}

const closeLocationSuggestions = () => {
  // Let a pointer selection run before hiding its target.
  setTimeout(() => { isLocationInputFocused.value = false }, 150)
}

const autoDetectLocation = async () => {
  if (isDetectingLocation.value) return
  isDetectingLocation.value = true
  try {
    setLocation(await detectCurrentLocation())
    toast.add({ title: t('components.expense_form.alerts.location_detected'), color: 'success' })
  } catch (error) {
    console.error('Location detection failed', error)
    toast.add({ title: t('components.expense_form.alerts.location_error'), color: 'error' })
  } finally {
    isDetectingLocation.value = false
  }
}

const categoryItems = computed(() => EXPENSE_CATEGORIES.map(value => ({
  value,
  label: t(`expenses.categories.${value}`)
})))

// The amount is edited as free text (so trailing decimals like "1.0" or "1,"
// are not swallowed by numeric coercion) and mirrored into state.amount as a
// number for validation and saving. Both '.' and ',' are accepted as the
// decimal separator.
const amountInput = ref('')
watch(amountInput, (raw) => {
  // Keep only digits and a single decimal separator (first one wins).
  let cleaned = raw.replace(/[^0-9.,]/g, '')
  const firstSep = cleaned.search(/[.,]/)
  if (firstSep !== -1) {
    cleaned = cleaned.slice(0, firstSep + 1) + cleaned.slice(firstSep + 1).replace(/[.,]/g, '')
  }
  if (cleaned !== raw) {
    amountInput.value = cleaned // Re-runs the watcher with the sanitised value.
    return
  }
  if (cleaned === '') {
    state.amount = undefined
    return
  }
  const parsed = Number.parseFloat(cleaned.replace(',', '.'))
  state.amount = Number.isFinite(parsed) ? parsed : undefined
})

const splitCountInput = ref(String(DEFAULT_SPLIT_COUNT))
watch(splitCountInput, (raw) => {
  const cleaned = raw.replace(/[^0-9]/g, '')
  if (cleaned !== raw) {
    splitCountInput.value = cleaned
    return
  }
  if (cleaned === '') {
    state.splitCount = undefined
    return
  }
  const parsed = Number.parseInt(cleaned, 10)
  state.splitCount = Number.isSafeInteger(parsed) ? parsed : undefined
})

const setSplitCount = (count: number) => {
  const next = Math.max(MIN_SPLIT_COUNT, Math.trunc(count))
  state.splitCount = next
  splitCountInput.value = String(next)
}

const stepSplitCount = (delta: number) => {
  const current = isValidSplitCount(state.splitCount)
    ? state.splitCount
    : (delta > 0 ? MIN_SPLIT_COUNT - 1 : MIN_SPLIT_COUNT)
  setSplitCount(current + delta)
}

watch(() => state.isSplit, (enabled) => {
  if (enabled && !isValidSplitCount(state.splitCount)) {
    setSplitCount(DEFAULT_SPLIT_COUNT)
  }
})

const splitShare = computed(() =>
  state.isSplit ? calculateSplitAmount(state.amount, state.splitCount) : undefined)

// Two hidden inputs: a plain file picker and a camera capture (mobile).
const uploadInput = ref<HTMLInputElement | null>(null)
const cameraInput = ref<HTMLInputElement | null>(null)
const isProcessingTicket = ref(false)

// Crop step: images are routed through the cropper before compression.
const isCropOpen = ref(false)
const cropSrc = ref<string | null>(null)
const pendingTicketName = ref('ticket.jpg')

const ticketIsImage = computed(() => Boolean(state.ticketType?.startsWith('image/')))
const ticketIsPdf = computed(() => state.ticketType === 'application/pdf')

const formatBytes = (bytes: number) => {
  if (bytes <= 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB']
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)))
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`
}

// Decoded byte size of the stored ticket data URL, shown next to the file name.
const ticketSize = computed(() => {
  if (!state.ticket && state.ticketSize) return formatBytes(state.ticketSize)
  if (!state.ticket) return null
  const base64 = state.ticket.slice(state.ticket.indexOf(',') + 1)
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return formatBytes(Math.floor((base64.length * 3) / 4) - padding)
})

const triggerUpload = () => uploadInput.value?.click()
const triggerCamera = () => cameraInput.value?.click()

const notifyTicketError = (error: unknown) => {
  const reason = error instanceof TicketProcessingError ? error.reason : 'error'
  const maxMb = Math.round(MAX_TICKET_BYTES / (1024 * 1024))
  const messages: Record<string, string> = {
    too_large: t('components.expense_form.alerts.ticket_too_large', { size: maxMb }),
    invalid: t('components.expense_form.alerts.ticket_invalid'),
    error: t('components.expense_form.alerts.ticket_error')
  }
  toast.add({ title: messages[reason] || messages.error, color: 'error' })
}

async function onTicketSelected(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  // Allow re-selecting the same file later.
  input.value = ''
  if (!file) return

  // Images go through the crop step first; PDFs are stored directly.
  if (isImageFile(file)) {
    try {
      cropSrc.value = await fileToDataUrl(file)
      pendingTicketName.value = file.name || 'ticket.jpg'
      isCropOpen.value = true
    } catch (error) {
      notifyTicketError(error)
    }
    return
  }

  isProcessingTicket.value = true
  try {
    const ticket = await processDocumentFile(file)
    state.ticket = ticket.dataUrl
    state.ticketId = undefined
    state.ticketName = ticket.name
    state.ticketType = ticket.type
    state.ticketSize = undefined
  } catch (error) {
    notifyTicketError(error)
  } finally {
    isProcessingTicket.value = false
  }
}

async function onCropConfirm(blob: Blob, grayscale: boolean) {
  isProcessingTicket.value = true
  try {
    const ticket = await compressImageToDataUrl(blob, pendingTicketName.value, { grayscale })
    state.ticket = ticket.dataUrl
    state.ticketId = undefined
    state.ticketName = ticket.name
    state.ticketType = ticket.type
    state.ticketSize = undefined
  } catch (error) {
    notifyTicketError(error)
  } finally {
    isProcessingTicket.value = false
    cropSrc.value = null
  }
}

const onCropCancel = () => {
  cropSrc.value = null
}

// Re-open the cropper to adjust an image ticket that was already attached.
const editTicket = () => {
  if (!state.ticket || !ticketIsImage.value) return
  cropSrc.value = state.ticket
  pendingTicketName.value = state.ticketName || 'ticket.jpg'
  isCropOpen.value = true
}

const removeTicket = () => {
  state.ticket = undefined
  state.ticketId = undefined
  state.ticketName = undefined
  state.ticketType = undefined
  state.ticketSize = undefined
}

const isViewerOpen = ref(false)
const viewTicket = () => {
  if (state.ticket) isViewerOpen.value = true
}

// OCR: read the attached image ticket locally and prefill empty fields. The
// engine (tesseract.js) and its language model are loaded on demand.
const isExtracting = ref(false)
const extractProgress = ref(0)

async function extractFromTicket() {
  if (isExtracting.value || !state.ticket || (!ticketIsImage.value && !ticketIsPdf.value)) return
  isExtracting.value = true
  extractProgress.value = 0
  try {
    // PDFs are rasterised first (OCR only reads images); images go straight in.
    const images = ticketIsPdf.value
      ? await renderPdfToImages(state.ticket)
      : [state.ticket]
    if (images.length === 0) throw new Error('no_pages')

    const parsed = settingsStore.openAiApiKey
      ? await analyzeReceiptWithOpenAi(images, settingsStore.openAiApiKey)
      : parseReceiptText(await recognizeImages(images, (p) => { extractProgress.value = Math.round(p * 100) }))

    const filled: string[] = []
    if (parsed.description && !state.description.trim()) {
      state.description = parsed.description
      filled.push(t('components.expense_form.description'))
    }
    if (parsed.amount != null && state.amount == null) {
      amountInput.value = String(parsed.amount)
      filled.push(t(state.isSplit ? 'components.expense_form.total_amount' : 'components.expense_form.amount'))
    }
    // Only override the date for a brand-new expense (it defaults to "now").
    // If the receipt does not print a time, preserve the form's current time.
    if (parsed.dateTime && !isEditing.value) {
      state.dateTime = parsed.dateTime
      filled.push(t('components.expense_form.date'))
    } else if (parsed.date && !isEditing.value) {
      const currentTime = state.dateTime.split('T')[1] || formatLocalNow().split('T')[1]
      state.dateTime = `${parsed.date}T${currentTime}`
      filled.push(t('components.expense_form.date'))
    }
    if (parsed.location && !state.locationLabel.trim()) {
      setLocation({ label: parsed.location })
      filled.push(t('components.expense_form.location'))
    }
    if (parsed.category && !state.category) {
      state.category = parsed.category
      filled.push(t('components.expense_form.category'))
    }

    if (filled.length > 0) {
      toast.add({
        title: t('components.expense_form.alerts.ocr_success'),
        description: filled.join(', '),
        color: 'success'
      })
    } else {
      toast.add({ title: t('components.expense_form.alerts.ocr_empty'), color: 'warning' })
    }
  } catch (error) {
    console.error('OCR extraction failed', error)
    toast.add({ title: t('components.expense_form.alerts.ocr_error'), color: 'error' })
  } finally {
    isExtracting.value = false
  }
}

const schema = computed(() => z.object({
  description: z.string().min(1, t('components.expense_form.validation.description_required')),
  dateTime: z.string().min(1, t('components.expense_form.validation.date_required')),
  amount: z.number({ message: t('components.expense_form.validation.amount_required') })
    .positive(t('components.expense_form.validation.amount_positive')),
  category: z.custom<ExpenseCategory>(
    value => EXPENSE_CATEGORIES.includes(value as ExpenseCategory),
    { message: t('components.expense_form.validation.category_required') }
  ),
  isSplit: z.boolean().optional(),
  splitCount: z.number().optional()
}).refine(
  data => !data.isSplit || isValidSplitCount(data.splitCount),
  {
    message: t('components.expense_form.validation.split_count_min', { min: MIN_SPLIT_COUNT }),
    path: ['splitCount']
  }
).refine(
  data => !data.isSplit || !isValidSplitCount(data.splitCount) || calculateSplitAmount(data.amount, data.splitCount) !== undefined,
  {
    message: t('components.expense_form.validation.split_share_positive'),
    path: ['amount']
  }
))

const formatLocalNow = () => utcToLocalInput(new Date().toISOString())

const resetState = () => {
  if (props.initialData) {
    const splitInfo = getExpenseSplitInfo(props.initialData)
    const editableAmount = splitInfo ? splitInfo.totalAmount : props.initialData.amount

    state.description = props.initialData.description
    state.dateTime = utcToLocalInput(props.initialData.timestamp)
    state.isSplit = Boolean(splitInfo)
    state.splitCount = splitInfo ? splitInfo.splitCount : DEFAULT_SPLIT_COUNT
    splitCountInput.value = String(state.splitCount)
    state.amount = editableAmount
    amountInput.value = editableAmount != null ? String(editableAmount) : ''
    state.ticket = props.initialData.ticket
    state.ticketId = props.initialData.ticketId
    state.ticketName = props.initialData.ticketName
    state.ticketType = props.initialData.ticketType
    state.ticketSize = props.initialData.ticketSize
    state.category = resolveExpenseCategory(props.initialData)
    setLocation(props.initialData.location)
  } else {
    state.description = ''
    state.dateTime = formatLocalNow()
    state.isSplit = false
    state.splitCount = DEFAULT_SPLIT_COUNT
    splitCountInput.value = String(DEFAULT_SPLIT_COUNT)
    state.amount = undefined
    amountInput.value = ''
    state.ticket = undefined
    state.ticketId = undefined
    state.ticketName = undefined
    state.ticketType = undefined
    state.ticketSize = undefined
    state.category = undefined
    setLocation(undefined)
  }
}

watch(() => props.initialData, resetState, { immediate: true })

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function onSubmit(event: FormSubmitEvent<any>) {
  if (isLoading.value) return
  const splitResolution = resolveExpenseSplit(event.data.amount, state.isSplit, state.splitCount)
  if (!splitResolution) return

  isLoading.value = true

  try {
    const baseRecord: ExpenseRecord = {
      id: props.initialData?.id || uuidv4(),
      description: event.data.description.trim(),
      timestamp: localInputToUtc(event.data.dateTime),
      amount: splitResolution.amount,
      ...(splitResolution.splitCount != null && splitResolution.totalAmount != null
        ? {
            splitCount: splitResolution.splitCount,
            totalAmount: splitResolution.totalAmount
          }
        : {}),
      category: event.data.category,
      ...(state.location ? { location: state.location } : {}),
      ...(state.ticket || state.ticketId
        ? {
            ticket: state.ticket,
            ticketId: state.ticketId,
            ticketName: state.ticketName,
            ticketType: state.ticketType,
            ticketSize: state.ticketSize
          }
        : {})
    }

    const saveResult = isEditing.value
      ? await expenseStore.updateExpense(baseRecord)
      : await expenseStore.addExpense(baseRecord)

    toast.add({
      title: isEditing.value
        ? t('components.expense_form.alerts.updated')
        : t('components.expense_form.alerts.saved'),
      description: saveResult.attachmentRemoved
        ? t('components.expense_form.alerts.ticket_removed_for_space')
        : undefined,
      color: saveResult.attachmentRemoved ? 'warning' : 'success'
    })

    if (!isEditing.value) {
      resetState()
    }

    emit('saved', saveResult.expense)
  } catch (error) {
    console.error('Error saving expense', error)
    toast.add({ title: t('components.expense_form.alerts.save_error'), color: 'error' })
  } finally {
    isLoading.value = false
  }
}

const submitLabel = computed(() => {
  const base = isEditing.value
    ? t('components.expense_form.update')
    : t('components.expense_form.save')
  return state.isSplit && splitShare.value != null
    ? `${base} · ${formatCurrency(splitShare.value)}`
    : base
})
</script>

<template>
  <UForm :schema="schema" :state="state" class="flex flex-col gap-6" @submit="onSubmit">
    <!-- Uploading the receipt is the usual first step, so keep this section
         first in both the visual and keyboard navigation order. -->
    <UFormField
      name="ticket"
      class="rounded-2xl border-2 border-primary-300 bg-primary-50/70 p-5 shadow-sm
             dark:border-primary-800 dark:bg-primary-950/25">
      <div class="mb-4 flex items-start gap-3">
        <span
          class="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary-500
                 font-bold text-white shadow-sm">1</span>
        <div>
          <h3 class="font-semibold text-gray-900 dark:text-white">
            {{ $t('components.expense_form.ticket_step_title') }}
          </h3>
          <p class="text-sm text-gray-600 dark:text-gray-300">
            {{ $t('components.expense_form.ticket_step_description') }}
          </p>
        </div>
      </div>

      <!-- Hidden native inputs drive both the file picker and the camera. -->
      <input
        ref="uploadInput" type="file" accept="image/*,application/pdf" class="hidden"
        @change="onTicketSelected">
      <input
        ref="cameraInput" type="file" accept="image/*" capture="environment" class="hidden"
        @change="onTicketSelected">

      <div v-if="!state.ticket && !state.ticketId" class="flex flex-wrap gap-3">
        <UButton
          icon="i-heroicons-arrow-up-tray" color="primary" variant="solid" size="lg"
          :loading="isProcessingTicket" @click="triggerUpload">
          {{ $t('components.expense_form.ticket_upload') }}
        </UButton>
        <UButton
          icon="i-heroicons-camera" color="neutral" variant="outline" size="lg"
          :loading="isProcessingTicket" @click="triggerCamera">
          {{ $t('components.expense_form.ticket_camera') }}
        </UButton>
      </div>

      <div
        v-else
        class="flex items-center gap-3 rounded-lg border border-gray-200 p-3 dark:border-gray-800">
        <img
          v-if="ticketIsImage && state.ticket" :src="state.ticket" alt="ticket"
          class="h-16 w-16 cursor-pointer rounded object-cover" @click="viewTicket">
        <UIcon v-else name="i-heroicons-document" class="h-10 w-10 text-gray-400" />
        <div class="min-w-0 flex-1">
          <p class="truncate text-sm text-gray-700 dark:text-gray-300">{{ state.ticketName }}</p>
          <div class="flex items-center gap-2 text-xs">
            <span v-if="ticketSize" class="text-gray-400">{{ ticketSize }}</span>
            <button
              type="button" class="text-primary-500 hover:underline disabled:text-gray-400 disabled:no-underline"
              :disabled="!state.ticket" @click="viewTicket">
              {{ $t('components.expense_form.ticket_view') }}
            </button>
          </div>
        </div>
        <UButton
          v-if="ticketIsImage" icon="i-heroicons-scissors" color="neutral" variant="ghost" size="xs"
          :aria-label="$t('components.expense_form.ticket_edit')" @click="editTicket" />
        <UButton
          icon="i-heroicons-trash" color="error" variant="ghost" size="xs"
          :aria-label="$t('components.expense_form.ticket_remove')" @click="removeTicket" />
      </div>

      <!-- OCR: extract the expense fields from the attached image or PDF. -->
      <div
        v-if="state.ticket && (ticketIsImage || ticketIsPdf)"
        class="mt-4 rounded-xl border border-primary-200 bg-white/80 p-3 dark:border-primary-900 dark:bg-gray-900/60">
        <UButton
          icon="i-heroicons-sparkles" color="primary" variant="solid" size="lg" block
          :loading="isExtracting" @click="extractFromTicket">
          {{ isExtracting && extractProgress > 0
            ? $t('components.expense_form.ticket_extract_progress', { progress: extractProgress })
            : $t('components.expense_form.ticket_extract') }}
        </UButton>
        <p class="mt-1 text-xs text-gray-400">
          {{ $t(settingsStore.openAiApiKey
            ? 'components.expense_form.ticket_extract_hint_ai'
            : 'components.expense_form.ticket_extract_hint') }}
        </p>
      </div>
    </UFormField>

    <UFormField :label="$t('components.expense_form.description')" name="description" required>
      <UInput
        v-model="state.description" icon="i-heroicons-document-text"
        :placeholder="$t('components.expense_form.description_placeholder')" class="w-full" />
    </UFormField>

    <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
      <UFormField :label="$t('components.expense_form.date')" name="dateTime" required>
        <UInput v-model="state.dateTime" type="datetime-local" icon="i-heroicons-clock" class="w-full" />
      </UFormField>

      <UFormField :label="$t(state.isSplit ? 'components.expense_form.total_amount' : 'components.expense_form.amount')" name="amount" required>
        <UInput
          v-model="amountInput" type="text" inputmode="decimal"
          icon="i-heroicons-banknotes" placeholder="0.00" class="w-full" />
      </UFormField>
    </div>

    <div
      class="rounded-xl border p-4 transition-colors"
      :class="state.isSplit
        ? 'border-primary-300 bg-primary-50/50 dark:border-primary-800 dark:bg-primary-950/20'
        : 'border-gray-200 dark:border-gray-800'">
      <USwitch
        v-model="state.isSplit"
        :label="$t('components.expense_form.split_expense')"
        :description="$t('components.expense_form.split_expense_hint')" />

      <div
        v-if="state.isSplit"
        class="mt-4 space-y-4 border-t border-gray-200 pt-4 dark:border-gray-800">
        <UFormField :label="$t('components.expense_form.split_count')" name="splitCount" required>
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex flex-wrap items-center gap-2">
              <UButton
                v-for="preset in SPLIT_COUNT_PRESETS" :key="preset" type="button" size="sm"
                :color="state.splitCount === preset ? 'primary' : 'neutral'"
                :variant="state.splitCount === preset ? 'solid' : 'outline'"
                @click="setSplitCount(preset)">
                {{ preset }}
              </UButton>
            </div>

            <div class="flex items-center gap-2">
              <UButton
                type="button" icon="i-heroicons-minus" size="sm" color="neutral" variant="outline"
                :disabled="(state.splitCount ?? MIN_SPLIT_COUNT) <= MIN_SPLIT_COUNT"
                :aria-label="$t('components.expense_form.split_decrease')"
                @click="stepSplitCount(-1)" />
              <UInput
                v-model="splitCountInput" type="text" inputmode="numeric" class="w-20"
                :ui="{ base: 'text-center' }"
                :aria-label="$t('components.expense_form.split_count')" />
              <UButton
                type="button" icon="i-heroicons-plus" size="sm" color="neutral" variant="outline"
                :aria-label="$t('components.expense_form.split_increase')"
                @click="stepSplitCount(1)" />
            </div>
          </div>
        </UFormField>

        <div
          v-if="splitShare != null && state.amount != null && isValidSplitCount(state.splitCount)"
          class="flex items-center justify-between gap-3 rounded-lg border border-primary-200 bg-white/90 px-3 py-2.5 dark:border-primary-900 dark:bg-gray-900/70">
          <div class="min-w-0">
            <p class="text-sm font-medium text-gray-900 dark:text-white">
              {{ $t('components.expense_form.split_per_diner') }}
            </p>
            <p class="text-xs text-gray-500 dark:text-gray-400">
              {{ $t('components.expense_form.split_breakdown', {
                total: formatCurrency(state.amount),
                count: state.splitCount
              }) }}
            </p>
          </div>
          <span class="text-lg font-bold text-primary-600 dark:text-primary-400 whitespace-nowrap">
            {{ formatCurrency(splitShare) }}
          </span>
        </div>

        <p v-else-if="state.amount == null" class="text-xs text-gray-500 dark:text-gray-400">
          {{ $t('components.expense_form.split_waiting_amount') }}
        </p>
      </div>
    </div>

    <UFormField :label="$t('components.expense_form.category')" name="category" required>
      <USelect
        v-model="state.category" :items="categoryItems" option-attribute="label" value-attribute="value"
        icon="i-heroicons-tag" :placeholder="$t('components.expense_form.category_placeholder')" class="w-full" />
      <template #help>{{ $t('components.expense_form.category_hint') }}</template>
    </UFormField>

    <UFormField :label="$t('components.expense_form.location')" name="location">
      <div class="flex flex-col sm:flex-row gap-3">
        <div class="w-full">
          <UInput
            v-model="state.locationLabel" icon="i-heroicons-map-pin" autocomplete="off"
            :placeholder="$t('components.expense_form.location_placeholder')" class="w-full"
            @focus="isLocationInputFocused = true" @blur="closeLocationSuggestions" />
          <p v-if="isLocationSearchLoading" class="mt-2 text-xs text-gray-500">
            {{ $t('components.expense_form.location_searching') }}
          </p>
          <p v-else-if="hasLocationSearchError" class="mt-2 text-xs text-error-500">
            {{ $t('components.expense_form.location_autocomplete_error') }}
          </p>
          <div
            v-if="isLocationInputFocused && locationSuggestions.length"
            ref="locationSuggestionsElement"
            class="mt-1 max-h-64 w-full overflow-y-auto rounded-lg border border-gray-200 bg-white shadow-xl dark:border-gray-700 dark:bg-gray-900"
            role="listbox">
            <button
              v-for="suggestion in locationSuggestions" :key="suggestion.placeId" type="button"
              class="flex w-full items-start gap-3 border-b border-gray-100 px-3 py-3 text-left last:border-0 hover:bg-gray-50 focus:bg-gray-50 focus:outline-none dark:border-gray-800 dark:hover:bg-gray-800 dark:focus:bg-gray-800"
              role="option" @mousedown.prevent @click="selectLocation(suggestion)">
              <UIcon name="i-heroicons-map-pin" class="mt-0.5 size-5 shrink-0 text-gray-500" />
              <span class="min-w-0">
                <span class="block truncate text-sm font-medium text-gray-900 dark:text-white">{{ suggestion.mainText }}</span>
                <span v-if="suggestion.secondaryText" class="block truncate text-xs text-gray-500 dark:text-gray-400">
                  {{ suggestion.secondaryText }}
                </span>
              </span>
            </button>
            <div class="px-3 py-2 text-right text-xs text-gray-500">Google Maps</div>
          </div>
        </div>
        <UButton
          type="button" icon="i-heroicons-map" color="neutral" variant="outline"
          :loading="isDetectingLocation" @click="autoDetectLocation">
          {{ $t('components.expense_form.detect_location') }}
        </UButton>
      </div>
      <template #help>{{ $t('components.expense_form.location_hint') }}</template>
    </UFormField>

    <TicketCropperModal
      v-model:open="isCropOpen" :src="cropSrc"
      @confirm="onCropConfirm" @cancel="onCropCancel" />

    <TicketViewerModal
      v-model:open="isViewerOpen" :src="state.ticket || null"
      :name="state.ticketName" :type="state.ticketType" />

    <div
      class="sticky bottom-0 z-20 -mx-6 -mb-6 border-t border-gray-200 bg-white/95 p-4
             shadow-[0_-8px_24px_rgba(0,0,0,0.08)] backdrop-blur dark:border-gray-800 dark:bg-gray-900/95">
      <UButton type="submit" block size="xl" :loading="isLoading">
        {{ submitLabel }}
      </UButton>
    </div>
  </UForm>
</template>
