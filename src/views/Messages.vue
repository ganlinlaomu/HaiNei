<template>
  <main class="chat-page">
    <header class="chat-header" :class="{ 'search-mode': searchOpen }">
      <template v-if="searchOpen">
        <button type="button" class="back-button" aria-label="关闭聊天搜索" @click="closeSearch">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>
        </button>
        <label class="chat-search-field">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
          <input
            ref="searchInput"
            v-model="searchQuery"
            type="search"
            autocomplete="off"
            placeholder="搜索当前聊天"
            aria-label="搜索当前聊天"
            @input="scheduleSearch"
            @keydown.esc="closeSearch"
          />
        </label>
        <span class="search-count">{{ searchStatusText }}</span>
      </template>
      <template v-else>
        <button type="button" class="back-button" aria-label="返回私信列表" @click="router.back()">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>
        </button>
        <button class="peer-profile avatar-profile-link" type="button" :aria-label="`查看 ${displayName} 的个人资料`" @click="openPeerProfile">
          <ProfileAvatar :pubkey="peerPubkey" :local-name="localName" :size="34" />
        </button>
        <button class="peer-profile name-profile-link" type="button" @click="openPeerProfile">{{ displayName }}</button>
        <button v-if="accepted" class="header-search-button" type="button" aria-label="语音通话" data-live-audio-action data-ringtone-arm @pointerdown="preloadCall" @click="startVoiceCall">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/></svg>
        </button>
        <button v-if="accepted" class="header-search-button" type="button" aria-label="视频通话" data-live-audio-action data-ringtone-arm @pointerdown="preloadCall" @click="startVideoCall">
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="13" height="12" rx="2"/><path d="m16 10 5-3v10l-5-3z"/></svg>
        </button>
        <button class="header-search-button" type="button" aria-label="聊天中的图片、视频、文件和链接" @click="openSharedMedia">
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/></svg>
        </button>
        <button class="header-search-button" type="button" aria-label="搜索当前聊天" @click="openSearch">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
        </button>
      </template>
      <div v-if="searchOpen && searchQuery.trim()" class="chat-search-results">
        <div v-if="searching && searchResults.length === 0" class="search-result-state">正在搜索本机历史消息…</div>
        <div v-else-if="searchComplete && searchResults.length === 0" class="search-result-state">未找到相关消息</div>
        <template v-if="searchResults.length > 0">
          <button
            v-for="result in visibleSearchResults"
            :key="result.id"
            class="chat-search-result"
            type="button"
            @click="selectSearchResult(result.id)"
          >
            <span class="search-result-meta">
              <strong>{{ result.senderPubkey === keys.pkHex ? "你" : displayName }}</strong>
              <time>{{ formatSearchTime(result.createdAt) }}</time>
            </span>
            <span class="search-result-preview">{{ result.preview }}</span>
          </button>
          <button v-if="hiddenSearchResultCount > 0" class="search-result-more" type="button" @click="showMoreSearchResults">
            显示更多结果（剩余 {{ hiddenSearchResultCount }} 条）
          </button>
          <div v-if="searching" class="search-result-state compact">正在继续搜索更早的消息…</div>
          <div v-else-if="searchComplete" class="search-result-state compact">搜索完成</div>
        </template>
      </div>
    </header>

    <section ref="messageList" class="message-list" :class="{ reversed: reversedList }" aria-live="polite" @scroll.passive="handleMessageScroll" @click="attachmentMenuOpen = false">
      <!-- One content element: with .reversed the list is bottom-anchored (reverseScroll.ts) while rows keep their order. -->
      <div class="message-list-content">
      <div v-if="!accepted" class="relationship-notice">已不是已接受的好友，无法发送新消息。</div>
      <div v-if="accepted && messages.length === 0" class="empty-chat">开始一段私密对话</div>
      <div v-if="historyRescanActive && historyExhausted && messages.length > 0" class="history-rescan-notice">正在从服务器补回更早的消息…</div>
      <template v-for="(message, index) in windowMessages" :key="message.id">
        <time v-if="showWindowTimestamp(index)" class="message-time">{{ formatMessageTime(message.created_at) }}</time>
        <div
          class="message-line"
          :class="{ own: isOwn(message), 'message-highlight': highlightedMessageId === message.id, 'action-menu-source': actionMenuMessageId === message.id }"
          :data-message-id="message.id"
          @touchstart="handleMessageTouchStart(message, $event)"
          @touchmove="handleMessageTouchMove(message, $event)"
          @touchend="handleMessageTouchEnd(message)"
          @touchcancel="handleMessageTouchCancel(message)"
          @selectstart.prevent
          @dragstart.prevent
          @contextmenu.prevent="openMessageActionMenu(message, $event)"
        >
          <span v-if="!isOwn(message)" class="avatar-slot">
            <button v-if="showWindowAvatar(index)" class="message-avatar-link" type="button" :aria-label="`查看 ${displayName} 的个人资料`" @click="openPeerProfile">
              <ProfileAvatar :pubkey="peerPubkey" :local-name="localName" :size="28" />
            </button>
          </span>
          <span
            v-if="swipingMessageId === message.id && swipeOffset > SWIPE_INTENT_THRESHOLD && canReplyTo(message)"
            class="swipe-reply-indicator"
            :class="{ active: swipeOffset >= SWIPE_REPLY_THRESHOLD }"
            :style="swipeReplyIndicatorStyle()"
            aria-hidden="true"
          >
            <svg viewBox="0 0 24 24"><path d="M9 8 4 12l5 4"/><path d="M5 12h8a6 6 0 0 1 6 6"/></svg>
          </span>
          <div class="message-stack">
            <div class="message-bubble" :class="{ 'media-caption-bubble': !isDisappearing(message) && isMediaCaption(message), 'image-bubble': !isDisappearing(message) && !isMediaCaption(message) && hasMessageImage(message), 'audio-bubble': !isDisappearing(message) && hasAudio(message), 'file-bubble': !isDisappearing(message) && hasFile(message), 'disappearing-bubble': isDisappearing(message), 'recommendation-bubble': !isDisappearing(message) && !!friendRecommendation(message.content), 'location-bubble': !isDisappearing(message) && !!locationShare(message.content) }">
              <template v-if="isDisappearing(message)">
                <div v-if="isBurned(message)" class="burned-placeholder" role="status">
                  <span aria-hidden="true">✓</span> 临时消息已销毁
                </div>
                <div v-else-if="isOwn(message)" class="temporary-message">
                  <MentionText v-if="messageText(message.content)" class="bubble-text" :text="messageText(message.content)" />
                  <span v-else class="temporary-caption">临时消息</span>
                  <span class="temporary-caption">♨ 阅后即焚 · {{ burnDuration(message) }} 秒</span>
                  <span v-if="burnFallbackNotice(message)" class="temporary-caption temporary-fallback">{{ burnFallbackNotice(message) }}</span>
                </div>
                <div v-else-if="canShowTemporaryText(message)" class="temporary-message">
                  <MentionText class="bubble-text" :text="messageText(message.content)" />
                  <DmBurnCountdown class="temporary-countdown" :deadline="openedDeadlines[message.id]" />
                </div>
                <button v-else class="temporary-reveal" type="button" :disabled="openingMessageId === message.id" @click.stop="revealDisappearing(message)">
                  <strong>♨ 阅后即焚消息</strong>
                  <span>{{ openingMessageId === message.id ? "正在开启…" : "点击查看" }}</span>
                  <small>查看后 {{ burnDuration(message) }} 秒自动销毁</small>
                </button>
              </template>
              <template v-else>
              <button
                v-if="message.replyTo"
                class="quoted-message"
                type="button"
                :aria-label="`跳到引用消息：${quotedPreview(message.replyTo)}`"
                @click.stop="jumpToQuotedMessage(message.replyTo)"
              >
                <strong>{{ quotedAuthor(message.replyTo) }}</strong>
                <span>{{ quotedPreview(message.replyTo) }}</span>
              </button>
              <DmAudioMessage
                v-if="hasAudio(message)"
                :media="audioMedia(message)"
                :preview-url="message.outgoing?.audioPreviewUrl"
                :duration="message.outgoing?.audioDuration || audioMedia(message)?.duration || 0"
                :account-pubkey="keys.pkHex"
                :waveform-key="message.id"
                :own="isOwn(message)"
                :suspended="voiceCaptureOwnsAudioSession"
              />
              <DmFileMessage
                v-else-if="hasFile(message)"
                :media="fileMedia(message)"
                :pending-name="message.outgoing?.fileName"
                :pending-size="message.outgoing?.fileSize"
                :own="isOwn(message)"
              />
              <div v-else-if="hasVideo(message)" class="dm-video">
                <video v-if="message.outgoing?.videoPreviewUrl" :src="message.outgoing.videoPreviewUrl" class="dm-video-preview" controls playsinline preload="metadata"></video>
                <VideoPlayer v-else-if="videoMedia(message)" :video-data="dmVideoData(videoMedia(message)!)" />
                <span v-else class="temporary-caption">[视频]</span>
              </div>
              <template v-else-if="friendRecommendation(message.content)">
                <div class="recommended-friend-card">
                  <span class="recommendation-eyebrow">推荐朋友</span>
                  <div class="recommendation-identity">
                    <ProfileAvatar :pubkey="friendRecommendation(message.content)!.pubkey" :size="42" />
                    <div class="recommendation-identity-text">
                      <strong>{{ recommendationName(friendRecommendation(message.content)!) }}</strong>
                      <small>{{ shortNpub(friendRecommendation(message.content)!.pubkey, 13, 8) }}</small>
                    </div>
                  </div>
                  <p class="recommendation-bio">{{ recommendationBio(friendRecommendation(message.content)!) || "暂无简介" }}</p>
                  <button class="recommendation-action" type="button"
                    :disabled="recommendationActionDisabled(friendRecommendation(message.content)!.pubkey)"
                    @click.stop="actOnRecommendation(friendRecommendation(message.content)!.pubkey)">
                    {{ recommendationActionLabel(friendRecommendation(message.content)!.pubkey) }}
                  </button>
                  <span class="recommendation-hint">昵称和简介由推荐人转发，尚未由被推荐人向你确认</span>
                </div>
              </template>
              <DmLocationCard v-else-if="locationShare(message.content)" :location="locationShare(message.content)!" :own="isOwn(message)" :peer="peerPubkey" :peer-name="displayName" />
              <template v-else-if="isMediaCaption(message)">
                <img v-if="message.outgoing?.imagePreviewUrl" :src="message.outgoing.imagePreviewUrl" class="optimistic-image" alt="待发送私信图片" />
                <PostImagePreview v-else :content="message.content" :show-all="true" alt-text="私信图片" />
                <div class="caption-area">
                  <MentionText class="bubble-text" :text="messageText(message.content)" />
                  <DmMessageMeta variant="caption" :time="formatBubbleTime(message.created_at)" :own="isOwn(message)"
                    :status="isOwn(message) ? statusLabel(message) : ''" :read="statusKind(message) === 'read'" :failed="isFailed(message)"
                    :retryable="!!message.outgoing && isFailed(message)" :retrying="!!message.outgoing && retryingOutgoingIds.has(message.outgoing.localId)"
                    @retry="message.outgoing && retryOutgoingMessage(message.outgoing.localId)" />
                </div>
              </template>
              <template v-else>
                <MentionText v-if="messageText(message.content)" class="bubble-text" :text="messageText(message.content)" hide-card-links />
                <LinkCards v-if="messageText(message.content)" :text="messageText(message.content)" />

                <img v-if="message.outgoing?.imagePreviewUrl" :src="message.outgoing.imagePreviewUrl" class="optimistic-image" alt="待发送私信图片" />
                <PostImagePreview v-else-if="hasImage(message.content)" :content="message.content" :show-all="true" alt-text="私信图片" />
              </template>
              </template>
            </div>
            <DmMessageMeta v-if="!isMediaCaption(message) || isDisappearing(message)" variant="bubble" :time="formatBubbleTime(message.created_at)" :own="isOwn(message)"
              :status="isOwn(message) ? statusLabel(message) : ''" :read="statusKind(message) === 'read'" :failed="isFailed(message)"
              :retryable="!!message.outgoing && isFailed(message)" :retrying="!!message.outgoing && retryingOutgoingIds.has(message.outgoing.localId)"
              @retry="message.outgoing && retryOutgoingMessage(message.outgoing.localId)" />
          </div>
        </div>
      </template>
      </div>
    </section>

    <MessageActionMenu
      v-if="actionMenuMessage"
      :key="actionMenuMessage.id"
      :position="actionMenuPosition"
      :author="isOwn(actionMenuMessage) ? '你' : displayName"
      :preview="quotePreview(actionMenuMessage)"
      :can-copy="!!actionMenuCopyText"
      :importable="actionMenuImportable"
      :importing="importingDm"
      @close="closeMessageActionMenu"
      @reply="replyFromActionMenu"
      @copy="copyFromActionMenu"
      @save="saveDmFromActionMenu"
    />

    <button
      v-if="showJumpToLatest"
      class="jump-to-latest"
      type="button"
      :aria-label="pendingTailCount > 0 ? `回到最新消息，${pendingTailCount} 条新消息` : '回到最新消息'"
      @click="jumpToLatest"
    >
      <span aria-hidden="true">↓</span>
      <strong v-if="pendingTailCount > 0">{{ pendingTailCount }} 条新消息</strong>
    </button>

    <div class="composer-region">
      <div v-if="replyingToMessage" class="replying-preview" role="status">
        <div class="replying-copy">
          <strong>回复 {{ isOwn(replyingToMessage) ? "你自己" : displayName }}</strong>
          <span>{{ quotePreview(replyingToMessage) }}</span>
        </div>
        <button type="button" aria-label="取消引用回复" @click="cancelReply">×</button>
      </div>
      <div v-if="selectedImages.length" class="selected-images" aria-label="待发送图片和视频">
        <div v-for="(image, index) in selectedImages" :key="image.preview" class="selected-image" :class="{ video: image.kind === 'video' }">
          <video v-if="image.kind === 'video'" :src="`${image.preview}#t=0.1`" muted playsinline preload="metadata" :aria-label="`待发送视频 ${index + 1}`"></video>
          <img v-else :src="image.preview" :alt="`待发送图片 ${index + 1}`" />
          <span v-if="image.kind === 'video'" class="selected-video-badge" aria-hidden="true">▶</span>
          <button type="button" :aria-label="`移除第 ${index + 1} 个${image.kind === 'video' ? '视频' : '图片'}`" @click="removeSelectedImage(index)">×</button>
        </div>
      </div>
      <div v-if="selectedFiles.length" class="selected-files" aria-label="待发送文件">
        <div v-for="(file, index) in selectedFiles" :key="`${file.name}:${file.size}:${index}`" class="selected-file">
          <span class="selected-file-name">{{ file.name || "文件" }}</span>
          <small>{{ formatDmFileSize(file.size) }}</small>
          <button type="button" :aria-label="`移除文件 ${file.name}`" @click="removeSelectedFile(index)">×</button>
        </div>
      </div>
      <p v-if="voiceError" class="voice-error" role="alert">{{ voiceError }}</p>
      <div v-if="attachmentMenuOpen" class="dm-attachment-menu" role="menu" aria-label="添加消息内容">
        <button type="button" role="menuitem" @click="chooseImageFromMenu">
          <span aria-hidden="true">▧</span> 图片和视频
        </button>
        <button type="button" role="menuitem" @click="chooseFileFromMenu">
          <span aria-hidden="true">⎙</span> 文件
        </button>
        <button type="button" role="menuitem" @click="openRecommendationPicker">
          <span aria-hidden="true">♧</span> 推荐朋友
        </button>
        <button type="button" role="menuitem" @click="openLocationSheet">
          <span aria-hidden="true">⌖</span> 位置
        </button>
        <button type="button" role="menuitem" @click="enableDisappearing">
          <span aria-hidden="true">♨</span> 阅后即焚
        </button>
      </div>
      <div v-if="disappearingSeconds !== null && !voiceCaptureOwnsAudioSession" class="temporary-composer-mode" role="status">
        <span>♨ 阅后即焚</span>
        <label for="temporary-duration">阅后</label>
        <select id="temporary-duration" v-model.number="disappearingSeconds" aria-label="阅后销毁时间">
          <option :value="10">10 秒</option>
          <option :value="30">30 秒</option>
          <option :value="60">60 秒</option>
        </select>
        <button type="button" aria-label="关闭阅后即焚模式" @click="disableDisappearing">×</button>
      </div>
      <form class="chat-composer" @submit.prevent="submitMessage">
        <MentionSuggestions
          v-if="mentionOpen"
          :items="mentionMatches"
          :active-index="mentionActiveIndex"
          placement="above"
          @select="selectMention"
        />
        <div v-if="recordedAudio && !voiceCaptureOwnsAudioSession" class="composer-preview">
          <DmAudioMessage class="composer-voice-preview" :preview-url="recordedAudio.preview" :duration="recordedAudio.duration" :own="true" />
          <button class="composer-icon-button remove-audio" type="button" aria-label="删除录音" @click="clearRecordedAudio">×</button>
          <button class="composer-icon-button send-button" type="submit" aria-label="发送" :disabled="!canSend">
            <span class="composer-icon-visual send-visual" aria-hidden="true">
              <svg viewBox="0 0 24 24"><path d="m5 12 14-7-4 14-3-6-7-1Z"/><path d="m12 13 7-8"/></svg>
            </span>
          </button>
        </div>

        <div v-else class="composer-normal" :class="{ 'voice-active': voiceCaptureOwnsAudioSession }">
          <div
            v-if="voiceCaptureOwnsAudioSession"
            class="composer-recording"
            :class="{ locked: voiceLocked, cancelling: voiceGestureHint === 'cancel' }"
            role="status"
            aria-live="polite"
          >
            <span class="recording-dot" aria-hidden="true"></span>
            <strong>{{ formatVoiceDuration(recordingElapsed) }}</strong>
            <span class="voice-waveform" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>
            <template v-if="finishingRecording">
              <span class="finishing-label">处理中…</span>
            </template>
            <template v-else-if="voiceLocked">
              <span class="voice-lock-label">已锁定</span>
              <button type="button" @click="cancelVoiceRecording">取消</button>
              <button type="button" class="finish-recording" @click="finishVoiceRecording(undefined, true)">发送</button>
            </template>
            <span v-else class="voice-gesture-hint">{{ voiceGestureHint === "cancel" ? "松开取消" : voiceGestureHint === "lock" ? "松开锁定" : "松开发送 · ← 取消 · ↑ 锁定" }}</span>
          </div>
          <template v-else>
            <textarea
              ref="textInput"
              v-model="draft"
              rows="1"
              enterkeyhint="enter"
              autocomplete="off"
              :placeholder="accepted ? (disappearingSeconds !== null ? '输入临时消息……' : '输入消息……') : '仅已接受好友可发送私信'"
              :disabled="!accepted || !keys.pkHex"
              @input="onMentionInput"
              @focus="handleComposerFocus"
              @blur="handleComposerBlur"
              @click="onMentionClick"
              @keydown="onMentionKeydown"
            ></textarea>
            <div class="composer-actions">
              <button
                type="button"
                class="composer-icon-button attachment-button"
                :disabled="!accepted || !keys.pkHex || disappearingSeconds !== null"
                aria-label="添加内容"
                :aria-expanded="attachmentMenuOpen"
                @click="attachmentMenuOpen = !attachmentMenuOpen"
              >
                <span class="composer-icon-visual" aria-hidden="true">
                  <svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>
                </span>
              </button>
              <span class="composer-actions-spacer" aria-hidden="true"></span>
              <button
                v-if="draft.trim() || selectedImages.length || selectedFiles.length"
                class="composer-icon-button send-button"
                type="submit"
                aria-label="发送"
                :disabled="!canSend"
              >
                <span class="composer-icon-visual send-visual" aria-hidden="true">
                  <svg viewBox="0 0 24 24"><path d="m5 12 14-7-4 14-3-6-7-1Z"/><path d="m12 13 7-8"/></svg>
                </span>
              </button>
            </div>
          </template>
          <button
            v-show="voiceCaptureOwnsAudioSession || (!draft.trim() && !selectedImages.length && !selectedFiles.length)"
            class="composer-icon-button microphone-button persistent-microphone"
            data-live-audio-action
            :class="{ active: voiceCaptureOwnsAudioSession }"
            type="button"
            aria-label="按住录音"
            :aria-pressed="voiceCaptureOwnsAudioSession"
            :disabled="!accepted || !keys.pkHex || finishingRecording || disappearingSeconds !== null"
            @touchstart.prevent="handleVoiceTouchStart"
            @mousedown.prevent="handleVoiceMouseDown"
            @click.prevent
          >
            <span class="composer-icon-visual" aria-hidden="true">
              <svg viewBox="0 0 24 24"><rect x="8" y="3" width="8" height="12" rx="4"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M9 21h6"/></svg>
            </span>
          </button>
        </div>
      </form>
      <input ref="imageInput" class="attachment-file-input sr-file-input" type="file" accept="image/*,video/*" multiple :disabled="!accepted || !keys.pkHex" @change="selectImages" />
      <input ref="fileInput" class="attachment-file-input sr-file-input" type="file" multiple :disabled="!accepted || !keys.pkHex" @change="selectFiles" />
    </div>
    <LocationShareSheet
      v-if="locationSheetOpen"
      :peer-name="displayName"
      @close="locationSheetOpen = false"
      @send="sendLocation"
    />
    <RecommendationPicker
      v-if="recommendationPickerOpen"
      v-model:query="recommendationQuery"
      :peer-name="displayName"
      :selected="selectedRecommendation"
      :candidates="recommendableFriends"
      @close="closeRecommendationPicker"
      @select="selectRecommendation"
      @back="selectedRecommendation = null"
      @confirm="sendRecommendation"
    />
  </main>
</template>

<script setup lang="ts">
import { lastItem } from "@/utils/lastItem";
import { compareInboxItems } from "@/nostr/messaging/sync/sorting";
import { networkOnline } from "@/services/networkStatus";
import { onBeforeAccountLock } from "@/services/accountLifecycle";
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import PostImagePreview from "@/components/PostImagePreview.vue";
import DmAudioMessage from "@/components/DmAudioMessage.vue";
import DmFileMessage from "@/components/DmFileMessage.vue";
import { formatDmFileSize, MAX_DM_FILE_BYTES, parsePrivateFileMessage } from "@/nostr/messaging/privateFile";
import { takePendingShare } from "@/services/shareTarget";
import { onAccountMessageSyncStatus } from "@/services/accountMessageSync";
import { memoByContent } from "@/utils/memoByContent";
const VideoPlayer = defineAsyncComponent(() => import("@/components/VideoPlayer.vue"));
import DmBurnCountdown from "@/components/DmBurnCountdown.vue";
import ProfileAvatar from "@/components/ProfileAvatar.vue";
import MentionSuggestions from "@/components/MentionSuggestions.vue";
import MentionText from "@/components/MentionText.vue";
import LinkCards from "@/components/LinkCards.vue";
import MessageActionMenu from "@/components/MessageActionMenu.vue";
import RecommendationPicker from "@/components/RecommendationPicker.vue";
import DmLocationCard from "@/components/DmLocationCard.vue";
import DmMessageMeta from "@/components/DmMessageMeta.vue";
import LocationShareSheet from "@/components/LocationShareSheet.vue";
import { DIRECT_MESSAGE_TYPE, directMessagePreview } from "@/nostr/messaging/directMessages";
import { parseFriendRecommendation } from "@/nostr/messaging/friendRecommendation";
import { parseLocationShare } from "@/nostr/messaging/locationShare";
import { useLiveLocationStore } from "@/stores/liveLocation";
import { shortNpub } from "@/utils/nostrQr";
import { hasDisappearingMarker, DISAPPEARING_DM_TYPE, type BurnDuration } from "@/nostr/messaging/disappearingMessages";
import { syncedMessageRepository } from "@/repositories/syncedMessageRepository";
import { canImportDirectMessage } from "@/services/privateSpaceImport";
import { parsePrivateAudioMessage, parsePrivateVideoMessage, type PrivateVideoMedia } from "@/nostr/messaging/privateMedia";
import type { VideoData } from "@/utils/videoUtils";
import { useDmImageSelection } from "@/composables/useDmImageSelection";
import { useChatMessageWindow } from "@/composables/useChatMessageWindow";
import { useDmComposerActions } from "@/composables/useDmComposerActions";
import { directMessagesForPeer, joinChatHistory, recallChatHistory, rememberChatHistory, useDirectMessagesStore, WAITING_NETWORK_ERROR } from "@/stores/directMessages";
import { useFriendsStore } from "@/stores/friends";
import { useFriendshipsStore } from "@/stores/friendships";
import { useKeyStore } from "@/stores/keys";
import { useUIStore } from "@/stores/ui";
import { loadCallEngine, loadedCallEngine } from "@/stores/call";
import { useMessagesStore, type InboxItem, type InboxMutation } from "@/stores/messages";
import { privateProfileDisplayName, useProfilesStore } from "@/stores/profiles";
import { openProfile } from "@/utils/profileNavigation";
import { useMentionComposer } from "@/composables/useMentionComposer";
import { useDmSearch } from "@/composables/useDmSearch";
import { useBurnMessages } from "@/composables/useBurnMessages";
import { useVoiceRecorder } from "@/composables/useVoiceRecorder";
import { useDmDraft } from "@/composables/useDmDraft";
import { useFriendRecommendations } from "@/composables/useFriendRecommendations";
import { SWIPE_INTENT_THRESHOLD, SWIPE_REPLY_THRESHOLD, useMessageGestures } from "@/composables/useMessageGestures";
import { resizeComposerTextarea } from "@/utils/composerTextarea";
import { dmDeliveryLabel } from "@/utils/networkOperationFeedback";
import { quotedMessageExcerpt } from "@/utils/quotedMessageExcerpt";
import { warmEncryptedCommentImage } from "@/utils/commentImage";
import { canMarkConversationTailRead } from "@/utils/messageReadVisibility";
import type { MentionCandidate } from "@/utils/mentions";
import { loadAccountStoresOnce, waitForFirstPaint } from "@/utils/bottomTabActivation";
import { scheduleBackgroundTask, cancelBackgroundTask } from "@/services/backgroundWorkScheduler";

const route = useRoute();
const router = useRouter();
const keys = useKeyStore();
const ui = useUIStore();
// The call engine (WebRTC, media) loads on first use; warm it on touch.
function preloadCall() { void loadCallEngine().catch(() => undefined); }
async function startVideoCall() {
  try {
    const engine = loadedCallEngine();
    if (engine) await engine.startCall(peerPubkey.value, { video: true });
    else await (await loadCallEngine()).startCall(peerPubkey.value, { video: true });
  } catch (error) {
    ui.addToast(error instanceof Error ? error.message : "无法发起通话", 2_400, "error");
  }
}
async function startVoiceCall() {
  try {
    const engine = loadedCallEngine();
    if (engine) await engine.startCall(peerPubkey.value);
    else await (await loadCallEngine()).startCall(peerPubkey.value);
  } catch (error) {
    ui.addToast(error instanceof Error ? error.message : "无法发起通话", 2_400, "error");
  }
}
const messageStore = useMessagesStore();
const directMessages = useDirectMessagesStore();
const friendships = useFriendshipsStore();
const friends = useFriendsStore();
const profiles = useProfilesStore();
const peerPubkey = computed(() => String(route.params.pubkey || "").trim().toLowerCase());
const accepted = computed(() => friendships.loadedFor === keys.pkHex && friendships.isAccepted(peerPubkey.value));
const localName = computed(() => friends.list.find(friend => friend.pubkey === peerPubkey.value)?.name);
const displayName = computed(() => privateProfileDisplayName(profiles.getProfile(peerPubkey.value)?.nickname, peerPubkey.value, localName.value));
const historyMessages = ref<InboxItem[]>([]);
const historyCursor = ref<{createdAt:number;id:string}>();
const historyExhausted = ref(false);
/**
 * The one-time friend history rescan is still re-reading older messages: at
 * the top of local history, say so instead of looking like the beginning.
 */
const historyRescanActive = ref(false);
const stopRescanStatus = onAccountMessageSyncStatus(snapshot => {
  historyRescanActive.value = snapshot.accountPubkey === keys.pkHex.toLowerCase()
    && (snapshot.historyRescan === "running" || snapshot.historyRescan === "pending");
});
const messages = computed(() => {
  const peer = peerPubkey.value;
  const existing = directMessages.mergePeerHistory(peer, historyMessages.value, { historyComplete: historyExhausted.value });
  const results = new Map(existing.map(message => [message.id, message]));
  let added = false;
  // A tombstone is only metadata: do not reconstruct decrypted content.
  for (const [id, info] of Object.entries(directMessages.burnedById)) {
    if (info.peerPubkey !== peer) continue;
    const found = results.get(id);
    if (found) {
      results.set(id, { ...found, content: "" });
    } else if (info.createdAt && info.senderPubkey && info.conversationId && accepted.value) {
      results.set(id, {
        id, pubkey: info.senderPubkey, recipientPubkeys: [info.senderPubkey === keys.pkHex ? peer : keys.pkHex],
        conversationId: info.conversationId, created_at: info.createdAt, content: "",
        protocol: "nip17", transportKind: 1059, tags: [["t", DIRECT_MESSAGE_TYPE], ["t", DISAPPEARING_DM_TYPE]],
      });
      added = true;
    }
  }
  // `existing` is already sorted; replacing content keeps that order. Only a
  // reconstructed tombstone needs a new position.
  const values = [...results.values()];
  return added ? values.sort(compareInboxItems) : values;
});
/** Read the next older page; the returned commit applies it (or nothing if stale). */
async function readOlderPage(reset = false): Promise<(() => void) | undefined> {
  if (!reset && historyExhausted.value) return undefined;
  const account=keys.pkHex, peer=peerPubkey.value, cursor=historyCursor.value;
  const page=await directMessages.loadPeerHistoryPage(peer,reset ? undefined : cursor);
  return () => {
    if(account!==keys.pkHex || peer!==peerPubkey.value) return;
    // A page read ahead of the scroll is stale once history was reset or moved on.
    if(!reset && historyCursor.value!==cursor) return;
    if(reset) historyMessages.value=[];
    historyMessages.value=[...page.items,...historyMessages.value];
    historyCursor.value=page.cursor;
    historyExhausted.value=page.exhausted;
    if(page.authorizationPending) noteHistoryAuthorizationPending(account, peer);
  };
}
/**
 * A page read while the friend list could not be loaded left the friend's
 * messages out. Retry the friend list a few times; once it is readable,
 * read the chat again.
 */
const AUTHORIZATION_RETRY_LIMIT = 3;
let historyAuthorizationPending = false;
let authorizationRetries = 0;
let authorizationRereads = 0;
let authorizationRetryTimer: ReturnType<typeof setTimeout> | null = null;
const friendshipsReady = () => friendships.loadedFor === keys.pkHex && friendships.authorizationReady && !friendships.loading;
function clearHistoryAuthorizationPending() {
  historyAuthorizationPending = false;
  authorizationRetries = 0;
  authorizationRereads = 0;
  if (authorizationRetryTimer !== null) clearTimeout(authorizationRetryTimer);
  authorizationRetryTimer = null;
}
function rereadAfterAuthorization() {
  if (!historyAuthorizationPending || disposed || authorizationRereads >= AUTHORIZATION_RETRY_LIMIT) return;
  historyAuthorizationPending = false;
  authorizationRereads += 1;
  void load();
}
function noteHistoryAuthorizationPending(account: string, peer: string) {
  historyAuthorizationPending = true;
  if (friendshipsReady()) return void queueMicrotask(rereadAfterAuthorization);
  if (authorizationRetryTimer !== null || authorizationRetries >= AUTHORIZATION_RETRY_LIMIT) return;
  authorizationRetries += 1;
  authorizationRetryTimer = setTimeout(() => {
    authorizationRetryTimer = null;
    if (disposed || account !== keys.pkHex || peer !== peerPubkey.value) return;
    // Success flips friendshipsReady (the watcher re-reads); failure backs off.
    void friendships.ensureLoaded(account).then(ok => {
      if (!ok && historyAuthorizationPending) noteHistoryAuthorizationPending(account, peer);
    });
  }, 2_000 * authorizationRetries);
}
watch(friendshipsReady, ready => { if (ready) rereadAfterAuthorization(); });
async function fetchOlderPage(reset = false) {
  (await readOlderPage(reset))?.();
}
/**
 * Keep the older history this chat already read when the view unmounts or
 * switches peer, so reopening it shows it at once (store: rememberChatHistory).
 * By the time the view unmounts the route has already changed, so the peer
 * comes from historyOwner (set when the history was read), not the route.
 */
let historyOwner: { account: string; peer: string } | null = null;
function rememberHistory(account: string, peer: string) {
  if (!account || !peer || !historyMessages.value.length) return;
  // Locking or switching account resets the store before this view
  // unmounts: never put decrypted history back after that.
  if (!keys.isUnlocked || directMessages.loadedFor.toLowerCase() !== account.toLowerCase()) return;
  rememberChatHistory(account, peer, {
    items: historyMessages.value,
    cursor: historyCursor.value,
    exhausted: historyExhausted.value,
  });
}
/**
 * Paint remembered rows before any IndexedDB work. On the normal
 * chat -> directory -> chat path all account stores are still authoritative,
 * so making the user wait for a fresh first page only recreates the apparent
 * disappearance that the memory is meant to prevent.
 *
 * Never reveal the memory while authorization is unresolved: it contains
 * plaintext and a friendship may have been removed while this view was away.
 */
function showRememberedHistoryImmediately(account: string, peer: string) {
  if (!keys.isUnlocked
    || directMessages.loadedFor.toLowerCase() !== account.toLowerCase()
    || friendships.loadedFor.toLowerCase() !== account.toLowerCase()
    || friendships.loading
    || !friendships.authorizationReady
    || !friendships.isAccepted(peer)) return false;
  const remembered = recallChatHistory(account, peer);
  if (!remembered?.items.length) return false;
  const items = directMessagesForPeer(remembered.items, account, peer, {
    friendship: friendships.getRecord(peer),
    preference: directMessages.preferencesByPeer[peer],
    enforceAuthorization: true,
  });
  if (!items.length) return false;
  historyMessages.value = items;
  historyCursor.value = remembered.cursor;
  historyExhausted.value = remembered.exhausted;
  historyOwner = { account, peer };
  return true;
}
/**
 * Remembered rows painted early must also be scrolled to the latest message
 * in that same render: the bottom used to be set only after the fresh page
 * was read, so the chat first showed older rows, then jumped (~0.35 s on the
 * Pi). A jump to a source message (focus) keeps its own positioning.
 */
function showRememberedAtLatest(account: string, peer: string) {
  if (!showRememberedHistoryImmediately(account, peer)) return false;
  if (!sourceFocusReadSuppressed.value) {
    resetMessageWindow();
    void nextTick(setMessageListToBottom);
  }
  return true;
}
/** Join the remembered older history to the fresh first page, if they meet. */
function restoreRememberedHistory(account: string, peer: string) {
  const joined = joinChatHistory(recallChatHistory(account, peer), {
    items: historyMessages.value, cursor: historyCursor.value, exhausted: historyExhausted.value,
  });
  if (!joined) return;
  historyMessages.value = joined.items;
  historyCursor.value = joined.cursor;
  historyExhausted.value = joined.exhausted;
}
const searchContextMessages = ref<InboxItem[]>([]);
const searchContextActive = ref(false);
// A source jump is a historical inspection, not consent to mark the whole
// conversation read. Only an explicit "jump to latest" unlocks tail reads.
const sourceFocusReadSuppressed = ref(false);
const draft = ref("");
const replyingToId = ref("");
const draftReplyMessage = ref<InboxItem | undefined>();
// Quoted replies look their target up while rendering, up to three times a
// row; a linear scan of the whole conversation per lookup grew with the
// rendered window. One index per change of either list instead.
const messageById = computed(() => {
  const byId = new Map<string, InboxItem>();
  for (const message of searchContextMessages.value) byId.set(message.id, message);
  // The conversation wins over a search-context copy of the same message.
  for (const message of messages.value) byId.set(message.id, message);
  return byId;
});
const lookupMessage = (id?: string) => id ? messageById.value.get(id) : undefined;
const replyingToMessage = computed(() => lookupMessage(replyingToId.value) || (draftReplyMessage.value?.id === replyingToId.value ? draftReplyMessage.value : undefined));
const { scheduleDraftSave, flushDraft, pauseDraftPersistence, restoreDraft, clearAfterSend } = useDmDraft({
  account: () => keys.pkHex,
  peer: () => peerPubkey.value,
  isDisposed: () => disposed,
  messages: () => messages.value,
  draft,
  replyingToId,
  draftReplyMessage,
  directMessages,
});
const {
  searchOpen, searchQuery, searchResults, searching, searchComplete,
  visibleSearchResults, hiddenSearchResultCount, searchStatusText,
  scheduleSearch, cancelSearchRequest, resetSearch, showMoreSearchResults, dropSearchResults,
} = useDmSearch({
  account: () => keys.pkHex,
  peer: () => peerPubkey.value,
  search: (peer, query, options) => directMessages.searchPeerMessages(peer, query, options),
});
const searchInput = ref<HTMLInputElement | null>(null);
const { selectedImages, imageInput, clearSelectedImages, removeSelectedImage, selectImages, addImages } = useDmImageSelection({
  max: 9,
  notify: message => ui.addToast(message, 2200, "info"),
  warm: file => warmEncryptedCommentImage(file),
});
const attachmentMenuOpen = ref(false);
const MAX_SELECTED_FILES = 9;
const selectedFiles = ref<File[]>([]);
const fileInput = ref<HTMLInputElement | null>(null);
function addSelectedFiles(files: File[]) {
  let skippedLarge = 0;
  let skippedEmpty = 0;
  const next = [...selectedFiles.value];
  for (const file of files) {
    if (!file.size) { skippedEmpty += 1; continue; }
    if (file.size > MAX_DM_FILE_BYTES) { skippedLarge += 1; continue; }
    if (next.length >= MAX_SELECTED_FILES) {
      ui.addToast(`一次最多发送 ${MAX_SELECTED_FILES} 个文件`, 2200, "info");
      break;
    }
    next.push(file);
  }
  selectedFiles.value = next;
  if (skippedLarge) ui.addToast("超过 25MB 的文件无法发送", 2200, "info");
  else if (skippedEmpty) ui.addToast("已跳过空文件", 1800, "info");
}
function selectFiles(event: Event) {
  const input = event.target as HTMLInputElement;
  addSelectedFiles([...(input.files || [])]);
  input.value = "";
}
function removeSelectedFile(index: number) {
  selectedFiles.value = selectedFiles.value.filter((_, itemIndex) => itemIndex !== index);
}
function clearSelectedFiles() {
  selectedFiles.value = [];
}
/** Content shared in from another app (系统分享) lands in the composer, unsent. */
async function applyPendingShare() {
  const peer = peerPubkey.value;
  if (disposed || !accepted.value) return;
  const share = await takePendingShare(peer).catch(() => null);
  if (!share || disposed || peer !== peerPubkey.value) return;
  const media = share.files.filter(file => file.type.startsWith("image/") || file.type.startsWith("video/"));
  const documents = share.files.filter(file => !media.includes(file));
  if (media.length) addImages(media);
  if (documents.length) addSelectedFiles(documents);
  if (share.text) {
    draft.value = draft.value.trim() ? `${draft.value.trimEnd()}\n${share.text}` : share.text;
  }
}
function openSharedMedia() {
  void router.push(`/messages/${peerPubkey.value}/media`);
}
const {
  recommendationPickerOpen, recommendationQuery, selectedRecommendation, recommendableFriends,
  recommendationName, recommendationBio, recommendationActionLabel, recommendationActionDisabled,
  actOnRecommendation, showRecommendationPicker, closeRecommendationPicker, selectRecommendation, sendRecommendation,
} = useFriendRecommendations({
  peer: () => peerPubkey.value,
  accepted: () => accepted.value,
  isDisposed: () => disposed,
});
const disappearingSeconds = ref<BurnDuration | null>(null);
const {
  openedDeadlines, clockNow, openingMessageId,
  isDisappearing, burnFallbackNotice, burnDuration, isBurned, canShowTemporaryText,
  revealDisappearing, startBurnClock, stopBurnClock, checkBurnDeadlines,
  restoreOpenedDeadlines, syncBurnClockWithVisibility,
} = useBurnMessages({
  account: () => keys.pkHex,
  peer: () => peerPubkey.value,
  accepted: () => accepted.value,
  messages: () => messages.value,
  isOwn: message => isOwn(message),
  isDisposed: () => disposed,
  directMessages,
  notify: (message, durationMs, kind) => ui.addToast(message, durationMs, kind),
});
const {
  recording, finishingRecording, recordingElapsed, voiceLocked, voiceGestureHint, recordedAudio, voiceError,
  voiceCaptureOwnsAudioSession, formatVoiceDuration, clearRecordedAudio, cancelVoiceRecording,
  finishVoiceRecording, handleVoiceTouchStart, handleVoiceMouseDown,
} = useVoiceRecorder({
  account: () => keys.pkHex,
  peer: () => peerPubkey.value,
  accepted: () => accepted.value,
  isDisposed: () => disposed,
  hasPendingImage: () => selectedImages.value.length > 0,
  send: (result, account, peer) => sendVoiceRecordingResult(result, account, peer),
});
const textInput = ref<HTMLTextAreaElement | null>(null);
const mentionCandidates = computed<MentionCandidate[]>(() => {
  const peer = peerPubkey.value;
  return friends.getAcceptedList(friendships.isAccepted)
    .map(friend => {
      const profileName = profiles.getProfile(friend.pubkey)?.nickname?.trim();
      const label = profileName || friend.name?.trim() || `${friend.pubkey.slice(0, 8)}…`;
      return {
        pubkey: friend.pubkey,
        label,
        secondary: profileName && profileName !== label ? profileName : undefined,
        searchText: [friend.name || "", friend.note || "", profileName || ""].join(" "),
      };
    })
    .sort((a, b) => Number(b.pubkey === peer) - Number(a.pubkey === peer));
});
const {
  mentionOpen,
  mentionMatches,
  mentionActiveIndex,
  onMentionInput,
  onMentionFocus,
  onMentionClick,
  onMentionBlur,
  onMentionKeydown,
  selectMention,
  closeMention,
} = useMentionComposer(draft, textInput, mentionCandidates);
const messageList = ref<HTMLElement | null>(null);
const {
  swipingMessageId, swipeOffset, swipeReplyIndicatorStyle, resetMessageGesture,
  handleMessageTouchStart, handleMessageTouchMove, handleMessageTouchEnd, handleMessageTouchCancel,
} = useMessageGestures({
  canReplyTo: message => canReplyTo(message),
  onLongPress: message => openMessageActionMenu(message),
  onSwipeReply: message => startReply(message),
});
const highlightedMessageId = ref("");
const actionMenuMessageId = ref("");
const {
  reversed: reversedList,
  windowMessages, showJumpToLatest, pendingTailCount, retainedPlaybackMessageId,
  setMessageListToBottom, scrollToBottom, resetMessageWindow, focusWindowOn,
  handleMessageScroll, handleMessageMediaLoad, isTailRendered, isListNearBottom, disposeMessageWindow,
} = useChatMessageWindow({
  messages, messageList, peerPubkey, searchContextActive, searchContextMessages,
  sourceFocusReadSuppressed, historyExhausted,
  // The window applies the page itself, at the moment it re-anchors the list.
  fetchOlderPage: () => readOlderPage(),
  retainedIds: () => [actionMenuMessageId.value, swipingMessageId.value, highlightedMessageId.value],
  isDisposed: () => disposed,
  isLoading: () => loadingConversation,
  markRead: () => markVisibleMessagesRead(),
  onScroll: () => { if (actionMenuMessageId.value) closeMessageActionMenu(); },
});
const actionMenuPosition = ref({ top: 0, left: 12, width: 280 });
const actionMenuMessage = computed(() => lookupMessage(actionMenuMessageId.value));
const actionMenuCopyText = computed(() => actionMenuMessage.value ? messageText(actionMenuMessage.value.content) : "");
const importingDm = ref(false);
const actionMenuImportable = computed(() => {
  const message = actionMenuMessage.value;
  return !!message && canImportDirectMessage(
    message, keys.pkHex, peerPubkey.value, isDisappearing(message) || isBurned(message),
  );
});
let replyHighlightTimer: number | null = null;
let loadingConversation = false;
let loadGeneration = 0;
let disposed = false;
let composerFocused = false;
let composerFocusSettleTimer: number | null = null;

// Each row derives its kind and text from its content several times per
// render; content is immutable per string, so every parse is cached by it
// (memoByContent). Returned objects are shared: treat them as read-only.
const hasImage = memoByContent((content: string) => /!\[[^\]]*?\]\(\s*(?:https?:\/\/|blossom\+aesgcm:)[^\s)]+\s*\)/i.test(content));
const parseFileContent = memoByContent(parsePrivateFileMessage);
const parseAudioContent = memoByContent(parsePrivateAudioMessage);
const parseVideoContent = memoByContent(parsePrivateVideoMessage);
const messageText = memoByContent((content: string) => {
  if (parseFileContent(content)) return "";
  const preview = directMessagePreview(content);
  return ["[图片]", "[语音]", "[视频]", "[好友推荐]", "[位置]"].includes(preview) ? "" : preview;
});
const friendRecommendation = memoByContent(parseFriendRecommendation);
const locationShare = memoByContent(parseLocationShare);
const locationSheetOpen = ref(false);
const liveLocation = useLiveLocationStore();
const {
  canSend, submitMessage, sendVoiceRecordingResult, sendLocation,
  openRecommendationPicker, openLocationSheet, chooseImageFromMenu, chooseFileFromMenu, enableDisappearing, disableDisappearing,
} = useDmComposerActions({
  account: () => keys.pkHex,
  peer: () => peerPubkey.value,
  accepted: () => accepted.value,
  supportsNip44: () => keys.supportsNip44,
  isDisposed: () => disposed,
  draft, replyingToId,
  replyTarget: () => replyingToMessage.value?.id,
  cancelReply: () => cancelReply(),
  selectedImages, imageInput, clearSelectedImages,
  selectedFiles, fileInput, clearSelectedFiles,
  recording, recordedAudio, clearRecordedAudio, voiceError, voiceCaptureOwnsAudioSession,
  textInput, disappearingSeconds, attachmentMenuOpen, locationSheetOpen,
  showRecommendationPicker, clearAfterSend,
  directMessages,
  startLiveSharing: (peer, durationSeconds, location) => liveLocation.startSharing(peer, durationSeconds, location),
  notify: (message, durationMs, kind) => ui.addToast(message, durationMs, kind),
});
const audioMedia = (message: InboxItem) => parseAudioContent(message.content)?.media || null;
const hasAudio = (message: InboxItem) => !!message.outgoing?.hasAudio || !!audioMedia(message);
const videoMedia = (message: InboxItem) => parseVideoContent(message.content)?.media || null;
const hasVideo = (message: InboxItem) => !!message.outgoing?.hasVideo || !!videoMedia(message);
const fileMedia = (message: InboxItem) => parseFileContent(message.content)?.media || null;
const hasFile = (message: InboxItem) => !!message.outgoing?.hasFile || !!fileMedia(message);
const dmVideoData = (media: PrivateVideoMedia): VideoData => ({ type: "video", url: media.encryptedRef, provider: "Encrypted", embedUrl: media.encryptedRef });
const hasMessageImage = (message: InboxItem) => !!message.outgoing?.imagePreviewUrl || hasImage(message.content);
const isMediaCaption = (message: InboxItem) => hasMessageImage(message) && !!messageText(message.content);
const isOwn = (message: InboxItem) => message.pubkey === keys.pkHex;
const isFailed = (message: InboxItem) => message.outgoing?.state === "upload_failed" || message.outgoing?.state === "send_failed";
const retryingOutgoingIds = ref(new Set<string>());
async function retryOutgoingMessage(localId: string) {
  if (retryingOutgoingIds.value.has(localId) || !keys.isUnlocked) return;
  const account = keys.pkHex;
  const generation = keys.sessionGeneration;
  retryingOutgoingIds.value = new Set([...retryingOutgoingIds.value, localId]);
  try {
    // The existing durable queue owns retry and completion state.
    await directMessages.retry(localId);
  } catch {
    if (keys.isUnlocked && keys.pkHex === account && keys.sessionGeneration === generation)
      ui.addToast("重试发送失败，请稍后再试", 2_500, "error");
  } finally {
    const next = new Set(retryingOutgoingIds.value);
    next.delete(localId);
    retryingOutgoingIds.value = next;
  }
}

function handleBurnVisibility() {
  if (syncBurnClockWithVisibility()) {
    // Messages that arrived while hidden were deliberately left unread; the
    // gate re-checks that the newest messages are actually on screen.
    if (!loadingConversation) void markVisibleMessagesRead().catch(() => undefined);
  }
}
function quotePreview(message?: InboxItem) {
  if (!message) return "引用的消息暂不可用";
  if (isDisappearing(message)) return "阅后即焚消息";
  const preview = directMessagePreview(message.content);
  return quotedMessageExcerpt(preview || (hasAudio(message) ? "[语音]" : hasVideo(message) ? "[视频]" : hasFile(message) ? `[文件] ${message.outgoing?.fileName || ""}`.trim() : hasMessageImage(message) ? "[图片]" : "消息"));
}
function quotedMessage(replyTo?: string) {
  return lookupMessage(replyTo);
}
function quotedAuthor(replyTo?: string) {
  const quoted = quotedMessage(replyTo);
  return quoted ? (isOwn(quoted) ? "你" : displayName.value) : "引用消息";
}
function quotedPreview(replyTo?: string) {
  return quotePreview(quotedMessage(replyTo));
}
function canReplyTo(message: InboxItem) {
  return !isDisappearing(message) && accepted.value
    && /^[0-9a-f]{64}$/i.test(message.id)
    && (!message.outgoing || message.outgoing.state === "sent");
}
function startReply(message: InboxItem) {
  if (!canReplyTo(message)) return;
  draftReplyMessage.value = message;
  replyingToId.value = message.id;
  void nextTick(() => textInput.value?.focus());
}
function cancelReply() {
  replyingToId.value = "";
  draftReplyMessage.value = undefined;
}
function openMessageActionMenu(message: InboxItem, event?: MouseEvent) {
  if (!canReplyTo(message)) return;
  window.getSelection?.()?.removeAllRanges();
  const line = messageList.value?.querySelector<HTMLElement>(`[data-message-id="${message.id}"]`);
  const anchor = line?.querySelector<HTMLElement>(".message-bubble") || line;
  const rect = anchor?.getBoundingClientRect();
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.visualViewport?.height || window.innerHeight;
  const menuWidth = Math.min(300, Math.max(240, viewportWidth - 24));
  const hasCopyAction = !!messageText(message.content);
  const estimatedHeight = 62 + (hasCopyAction ? 104 : 52)
    + (canImportDirectMessage(message, keys.pkHex, peerPubkey.value, isDisappearing(message) || isBurned(message)) ? 52 : 0);
  const edge = 12;
  const gap = 8;

  let left = event?.clientX !== undefined
    ? event.clientX - menuWidth / 2
    : isOwn(message)
      ? (rect?.right || viewportWidth - edge) - menuWidth
      : (rect?.left || edge);
  left = Math.min(viewportWidth - menuWidth - edge, Math.max(edge, left));

  const anchorTop = event?.clientY ?? rect?.top ?? viewportHeight / 2;
  const anchorBottom = event?.clientY ?? rect?.bottom ?? viewportHeight / 2;
  const fitsBelow = anchorBottom + gap + estimatedHeight <= viewportHeight - edge;
  let top = fitsBelow ? anchorBottom + gap : anchorTop - estimatedHeight - gap;
  top = Math.min(viewportHeight - estimatedHeight - edge, Math.max(edge, top));

  resetMessageGesture();
  textInput.value?.blur();
  actionMenuPosition.value = { top, left, width: menuWidth };
  actionMenuMessageId.value = message.id;
}
function closeMessageActionMenu() {
  actionMenuMessageId.value = "";
}
function replyFromActionMenu() {
  const message = actionMenuMessage.value;
  closeMessageActionMenu();
  if (message) startReply(message);
}
async function saveDmFromActionMenu() {
  const message = actionMenuMessage.value;
  if (!message || importingDm.value || !canImportDirectMessage(
    message, keys.pkHex, peerPubkey.value, isDisappearing(message) || isBurned(message),
  )) return;
  const account = keys.pkHex;
  const generation = keys.sessionGeneration;
  const peer = peerPubkey.value;
  importingDm.value = true;
  try {
    const { importDirectMessageToPrivateSpace } = await import("@/services/privateSpaceImport");
    // Recheck the burn marker / deletion state just before copying.
    if (isDisappearing(message) || isBurned(message)) return;
    const result = await importDirectMessageToPrivateSpace(
      keys, message, peer, displayName.value, isDisappearing(message) || isBurned(message),
    );
    if (disposed || account !== keys.pkHex || generation !== keys.sessionGeneration || peer !== peerPubkey.value) return;
    closeMessageActionMenu();
    if (result.created) {
      const { notePrivateSpaceMutation } = await import("@/services/privateSpaceSync");
      if (!disposed && account === keys.pkHex && generation === keys.sessionGeneration) {
        notePrivateSpaceMutation(keys);
        ui.addToast("已摘录文字到私人空间", 1800, "success");
      }
    } else ui.addToast("这条私信已摘录过", 1800, "info");
  } catch {
    if (!disposed && account === keys.pkHex && generation === keys.sessionGeneration)
      ui.addToast("保存失败，请确认私人空间已解锁或内容未超出限制", 2300, "error");
  } finally { importingDm.value = false; }
}
async function copyFromActionMenu() {
  const text = actionMenuCopyText.value;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    ui.addToast("已复制", 1_500, "success");
    closeMessageActionMenu();
  } catch {
    ui.addToast("复制失败", 1_800, "error");
  }
}
async function highlightFocusedMessage(messageId: string) {
  const target = messageList.value?.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`);
  if (!target) return false;
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  highlightedMessageId.value = "";
  await nextTick();
  highlightedMessageId.value = messageId;
  if (replyHighlightTimer !== null) window.clearTimeout(replyHighlightTimer);
  replyHighlightTimer = window.setTimeout(() => {
    if (highlightedMessageId.value === messageId) highlightedMessageId.value = "";
    replyHighlightTimer = null;
  }, 1_250);
  return true;
}
async function focusMessage(messageId: string) {
  const targetIndex = messages.value.findIndex(message => message.id === messageId);
  if (targetIndex >= 0) {
    searchContextActive.value = false;
    searchContextMessages.value = [];
    await focusWindowOn(targetIndex);
  } else {
    const context = await directMessages.loadPeerMessageContext(peerPubkey.value, messageId, 20);
    if (!context.length) {
      ui.addToast("消息暂不可用", 1_800, "info");
      return false;
    }
    searchContextMessages.value = context;
    searchContextActive.value = true;
    showJumpToLatest.value = true;
    await nextTick();
  }
  if (await highlightFocusedMessage(messageId)) return true;
  ui.addToast("消息暂不可用", 1_800, "info");
  return false;
}
async function jumpToQuotedMessage(replyTo?: string) {
  if (replyTo) await focusMessage(replyTo);
}
function openPeerProfile(event?: Event) {
  return openProfile(router, keys.pkHex, peerPubkey.value, event);
}
function statusKind(message: InboxItem) {
  switch (message.outgoing?.state) {
    case "uploading":
    case "sending":
    case "upload_failed":
    case "send_failed":
      return message.outgoing.state;
    default: {
      // Store distinguishes the explicit opened-message receipt from the
      // cumulative read cursor, including when the message is already burned.
      return directMessages.outgoingReceiptStatus(peerPubkey.value, message) || "sent";
    }
  }
}
/** Paused until connectivity returns; resent automatically, not a failure. */
function waitingForNetwork(message: InboxItem) {
  return !networkOnline.value || message.outgoing?.lastError === WAITING_NETWORK_ERROR;
}
function statusLabel(message: InboxItem) {
  return dmDeliveryLabel(statusKind(message), waitingForNetwork(message));
}
function showWindowAvatar(index: number) {
  const current = windowMessages.value[index];
  if (!current || isOwn(current)) return false;
  const previous = windowMessages.value[index - 1];
  return !previous || previous.pubkey !== current.pubkey || current.created_at - previous.created_at > 300;
}
function showWindowTimestamp(index: number) {
  const current = windowMessages.value[index];
  if (!current) return false;
  const previous = windowMessages.value[index - 1];
  return !previous || current.created_at - previous.created_at > 900;
}
// One formatter each: toLocale*String builds a new Intl formatter per call,
// which was ~0.5 s per insertion of older rows. Same options, same output.
const messageTimeFormat = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const bubbleTimeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" });
function formatMessageTime(timestamp: number) {
  return messageTimeFormat.format(new Date(timestamp * 1000));
}
function formatBubbleTime(timestamp: number) {
  return bubbleTimeFormat.format(new Date(timestamp * 1000));
}
function formatSearchTime(timestamp: number) {
  return messageTimeFormat.format(new Date(timestamp * 1000));
}
function openSearch() {
  textInput.value?.blur();
  searchOpen.value = true;
  void nextTick(() => searchInput.value?.focus());
}
function closeSearch() {
  closeMention();
  searchInput.value?.blur();
  resetSearch();
}
async function selectSearchResult(messageId: string) {
  closeSearch();
  await focusMessage(messageId);
}
function exitSearchContext() {
  searchContextActive.value = false;
  searchContextMessages.value = [];
  resetMessageWindow();
}
const stopBeforeLock = onBeforeAccountLock(async account => {
  if (account !== keys.pkHex) return;
  // Do not leave an unlocked temporary message mounted while the account locks.
  openedDeadlines.value = {};
  stopBurnClock();
  closeRecommendationPicker();
  locationSheetOpen.value = false;
  await flushDraft(account);
  pauseDraftPersistence();
});
function resizeMessageComposer() {
  resizeComposerTextarea(textInput.value, composerFocused, {
    minHeight: 36,
    focusedMinHeight: 36,
    maxHeight: 108,
  });
}
watch(draft, () => {
  void nextTick(resizeMessageComposer);
}, { immediate: true });
function handleComposerFocus() {
  onMentionFocus();
  composerFocused = true;
  void nextTick(resizeMessageComposer);
  scrollToBottom();

  // iOS changes the visual viewport while the keyboard animates in. Re-apply
  // the bottom anchor once immediately and once after the animation as a
  // fallback for builds where VisualViewport resize is delayed or omitted.
  requestAnimationFrame(setMessageListToBottom);
  if (composerFocusSettleTimer !== null) window.clearTimeout(composerFocusSettleTimer);
  composerFocusSettleTimer = window.setTimeout(() => {
    composerFocusSettleTimer = null;
    if (composerFocused) setMessageListToBottom();
  }, 320);
}
function handleComposerBlur() {
  onMentionBlur();
  composerFocused = false;
  void nextTick(resizeMessageComposer);
  if (composerFocusSettleTimer !== null) window.clearTimeout(composerFocusSettleTimer);
  composerFocusSettleTimer = null;
}
function handleVisualViewportResize() {
  if (!composerFocused) return;
  requestAnimationFrame(setMessageListToBottom);
}

function markVisibleMessagesRead() {
  const list = messageList.value;
  // The latest canonical message may exist in the store without being on
  // screen (historical source/search context, paged messages or mid-scroll).
  if (!canMarkConversationTailRead({
    hasList: !!list,
    sourceFocused: sourceFocusReadSuppressed.value,
    searchingHistory: searchContextActive.value,
    tailRendered: isTailRendered(),
    nearBottom: isListNearBottom(),
    pageVisible: document.visibilityState === "visible",
  })) return Promise.resolve();
  // Showing a sealed preview is never equivalent to reading its content.
  const latest = lastItem(windowMessages.value.filter(message => !hasDisappearingMarker(message.tags)
    && (!message.outgoing || message.outgoing.state === "sent")));
  if (!latest) return Promise.resolve();
  // Scrolling at the tail calls this many times per second, and each
  // markPeerRead rescans the whole inbox. Skip a target already marked or in flight.
  const key = `${keys.pkHex}:${peerPubkey.value}:${latest.id}`;
  if (key === markedReadKey) return Promise.resolve();
  if (markReadFlight && markReadFlightKey === key) return markReadFlight;
  const flight: Promise<void> = directMessages.markPeerRead(peerPubkey.value, latest)
    .then(() => { markedReadKey = key; })
    .finally(() => {
      if (markReadFlight === flight) {
        markReadFlight = null;
        markReadFlightKey = "";
      }
    });
  markReadFlight = flight;
  markReadFlightKey = key;
  return flight;
}

let markedReadKey = "";
let markReadFlight: Promise<void> | null = null;
let markReadFlightKey = "";
function jumpToLatest() {
  // Explicit action: user now chooses to inspect the newest conversation.
  sourceFocusReadSuppressed.value = false;
  exitSearchContext();
  scrollToBottom();
  void nextTick(() => {
    setMessageListToBottom();
    void markVisibleMessagesRead();
  });
}

async function load() {
  const generation = ++loadGeneration;
  const sourceTarget = route.query.focus;
  sourceFocusReadSuppressed.value = typeof sourceTarget === "string" && /^[0-9a-f]{64}$/i.test(sourceTarget);
  loadingConversation = true;
  showJumpToLatest.value = false;
  pendingTailCount.value = 0;
  resetMessageWindow();
  const account = keys.pkHex;
  const peer = peerPubkey.value;
  if (!account || peer === account) {
    loadingConversation = false;
    return void router.replace("/conversations");
  }

  // Returning from another route must restore already-read rows before the
  // first paint; the fresh-page query below is reconciliation, not a gate.
  let rememberedShown = showRememberedAtLatest(account, peer);

  try {
    // Never make IndexedDB hydration or account-store checks compete with the
    // route transition. Paint the chat shell first, then hydrate local data.
    await waitForFirstPaint();
    if (generation !== loadGeneration || account !== keys.pkHex || peer !== peerPubkey.value) return;

    await loadAccountStoresOnce(account, [messageStore, friendships, friends, profiles]);
    if (generation !== loadGeneration || account !== keys.pkHex || peer !== peerPubkey.value) return;
    // A cold activation may not have had authoritative friendship state at
    // function entry. Restore as soon as loading it makes the memory safe.
    // Only then: a second restore would pull a reader who already started
    // scrolling back to the bottom.
    if (!rememberedShown) rememberedShown = showRememberedAtLatest(account, peer);

    // This is an indexed conversation query (and is normally already warmed by
    // the conversation list), so no full inbox scan is needed to render chat.
    await fetchOlderPage(true);
    if (generation !== loadGeneration || account !== keys.pkHex || peer !== peerPubkey.value) return;
    restoreRememberedHistory(account, peer);
    historyOwner = { account, peer };
    await directMessages.loadBurnedPeer(peer);
    const openRows = await syncedMessageRepository.listOpenedDisappearing(account, peer);
    if (generation !== loadGeneration || account !== keys.pkHex || peer !== peerPubkey.value) return;
    restoreOpenedDeadlines(openRows);
    if (generation !== loadGeneration || account !== keys.pkHex || peer !== peerPubkey.value) return;

    resetMessageWindow();
    await nextTick();
    setMessageListToBottom();

    // The visible conversation is usable now. Draft restoration and read-state
    // persistence are local follow-up work and must not block first interaction.
    loadingConversation = false;
    // PR3-B: explicit source jump from a private note; never reveal temporary DMs.
    if (sourceFocusReadSuppressed.value && typeof sourceTarget === "string") {
      await focusMessage(sourceTarget);
      showJumpToLatest.value = true;
    }
    void restoreDraft(account, peer).catch(() => undefined);
    if (!sourceFocusReadSuppressed.value)
      void markVisibleMessagesRead().catch(() => undefined);
  } finally {
    if (generation === loadGeneration) loadingConversation = false;
  }
}
let appliedInboxRevision = messageStore.inboxRevision;
function applyLatestInboxMutation() {
  // The watcher can coalesce several revisions into one run; replay each one
  // so a message that arrived between two flushes is not lost from this chat.
  const since = appliedInboxRevision;
  appliedInboxRevision = messageStore.inboxRevision;
  const mutations = messageStore.inboxMutationsSince(since)
    ?? (messageStore.lastInboxMutation ? [messageStore.lastInboxMutation] : []);
  for (const mutation of mutations) applyInboxMutation(mutation);
}

function applyInboxMutation(mutation: InboxMutation) {
  const account = keys.pkHex.toLowerCase();
  const peer = peerPubkey.value;
  if (!account || !peer || messageStore.loadedFor.toLowerCase() !== account) return;

  if (mutation.type === "insert" || mutation.type === "update") {
    // An older history item may already be evicted from the bounded inbox;
    // the mutation still carries it for an open chat that has paged that far.
    const item = mutation.itemId
      ? messageStore.inbox.find(message => message.id === mutation.itemId)
        || (mutation.item?.id === mutation.itemId ? mutation.item : undefined)
      : undefined;
    if (!item) return;
    const matched = directMessagesForPeer([item], account, peer, {
      friendship: friendships.getRecord(peer),
      preference: directMessages.preferencesByPeer[peer],
      enforceAuthorization: true,
    });
    if (!matched.length) return;
    const merged = new Map(historyMessages.value.map(message => [message.id, message]));
    for (const message of matched) merged.set(message.id, message);
    historyMessages.value = [...merged.values()].sort(compareInboxItems);
    return;
  }

  if (mutation.type === "reset") {
    historyMessages.value = [];
    historyCursor.value = undefined;
    historyExhausted.value = false;
  }
}

function handlePageHide() {
  flushDraft();
  stopBurnClock();
}
watch(() => messageStore.inboxRevision, applyLatestInboxMutation);
// PR1 burns durable rows, but the paginated Vue history may still reference the
// decrypted objects. Scrub that memory mirror immediately on remote or local burn.
watch(() => directMessages.burnedById, burned => {
  const masked = (items: InboxItem[]) => items.map(item => burned[item.id] ? { ...item, content: "" } : item);
  historyMessages.value = masked(historyMessages.value);
  searchContextMessages.value = masked(searchContextMessages.value);
  dropSearchResults(item => !!burned[item.id]);
  if (draftReplyMessage.value && burned[draftReplyMessage.value.id]) draftReplyMessage.value = undefined;
});
onMounted(() => {
  document.addEventListener("visibilitychange", handleBurnVisibility);
  window.addEventListener("pageshow", handleBurnVisibility);
  startBurnClock();
  window.visualViewport?.addEventListener("resize", handleVisualViewportResize);
  window.addEventListener("pagehide", handlePageHide);
  messageList.value?.addEventListener("load", handleMessageMediaLoad, true);
  void load().then(applyPendingShare);
  // Chat-only idle warming: never parse WebRTC while the home screen boots,
  // but normally have its methods ready before the user presses call.
  scheduleBackgroundTask("chat-call-warmup", async () => { await loadCallEngine(); }, { priority: "idle", timeoutMs: 1_500 });
});
watch([draft, replyingToId], scheduleDraftSave);
watch([() => keys.pkHex, peerPubkey], (_next, previous) => {
  // Same account, other peer: keep what the previous chat had read.
  if (historyOwner && previous?.[0] === keys.pkHex) rememberHistory(historyOwner.account, historyOwner.peer);
  historyOwner = null;
  clearHistoryAuthorizationPending();
  historyMessages.value = [];
  historyCursor.value = undefined;
  historyExhausted.value = false;
  openedDeadlines.value = {};
  disappearingSeconds.value = null;
  attachmentMenuOpen.value = false;
  closeRecommendationPicker();
  locationSheetOpen.value = false;
  clearSelectedImages();
  clearSelectedFiles();
  openingMessageId.value = "";
  if (previous?.[0] && previous?.[1]) flushDraft(previous[0], previous[1]);
  pauseDraftPersistence();
  closeSearch();
  exitSearchContext();
  cancelVoiceRecording();
  clearRecordedAudio();
  cancelReply();
  closeMessageActionMenu();
  resetMessageGesture();
  retainedPlaybackMessageId.value = "";
  highlightedMessageId.value = "";
  if (replyHighlightTimer !== null) window.clearTimeout(replyHighlightTimer);
  replyHighlightTimer = null;
  void load();
});
watch(() => route.query.focus, target => {
  if (loadingConversation) return;
  if (typeof target === "string" && /^[0-9a-f]{64}$/i.test(target)) {
    sourceFocusReadSuppressed.value = true;
    showJumpToLatest.value = true;
    void focusMessage(target);
  } else {
    sourceFocusReadSuppressed.value = false;
  }
});
onBeforeUnmount(() => {
  if (historyOwner) rememberHistory(historyOwner.account, historyOwner.peer);
  historyOwner = null;
  stopRescanStatus();
  cancelBackgroundTask("chat-call-warmup");
  stopBeforeLock();
  disposed = true;
  clearHistoryAuthorizationPending();
  flushDraft();
  pauseDraftPersistence();
  cancelSearchRequest();
  window.removeEventListener("pagehide", handlePageHide);
  document.removeEventListener("visibilitychange", handleBurnVisibility);
  window.removeEventListener("pageshow", handleBurnVisibility);
  stopBurnClock();
  window.visualViewport?.removeEventListener("resize", handleVisualViewportResize);
  messageList.value?.removeEventListener("load", handleMessageMediaLoad, true);
  handleComposerBlur();
  loadGeneration += 1;
  disposeMessageWindow();
  if (replyHighlightTimer !== null) window.clearTimeout(replyHighlightTimer);
  replyHighlightTimer = null;
  closeMessageActionMenu();
  resetMessageGesture();
  messageList.value?.style.removeProperty("overflow-anchor");
  clearSelectedImages();
  cancelVoiceRecording();
  clearRecordedAudio();
});
</script>

<style scoped>
.chat-page{position:fixed;inset:0;z-index:1000;display:grid;width:100%;max-width:none;margin:0;box-sizing:border-box;grid-template-rows:auto minmax(0,1fr) auto;background:var(--bg-fff);color:var(--fg-0f1419)}
.chat-header{position:relative;z-index:8;display:grid;grid-template-columns:38px 34px minmax(0,1fr) auto auto;align-items:center;gap:8px;min-height:54px;padding:0 12px;border-bottom:1px solid var(--bd-eff1f3);background:var(--bg-fff)}.chat-header.search-mode{grid-template-columns:38px minmax(0,1fr) auto}.header-search-button{display:grid;width:38px;height:42px;padding:8px;place-items:center;border:0;border-radius:50%;background:transparent;color:var(--fg-0f1419)}.header-search-button:active{background:var(--bg-eff3f4)}.header-search-button svg,.chat-search-field svg{width:21px;height:21px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round}.chat-search-field{display:grid;grid-template-columns:20px minmax(0,1fr);align-items:center;gap:7px;height:38px;padding:0 11px;border-radius:999px;background:var(--bg-eff3f4);color:var(--fg-536471)}.chat-search-field input{min-width:0;width:100%;height:38px;padding:0;border:0;outline:0;background:transparent;color:var(--fg-0f1419);font-size:16px}.search-count{min-width:32px;color:var(--fg-657786);font-size:12px;text-align:right;white-space:nowrap}.chat-search-results{position:absolute;top:54px;right:0;left:0;z-index:9;max-height:min(56vh,520px);overflow-y:auto;border-bottom:1px solid var(--bd-e2e8f0);background:var(--bg-fff);box-shadow:0 12px 28px rgba(15,23,42,.12)}.search-result-state{padding:28px 18px;color:var(--fg-657786);font-size:13px;text-align:center}.search-result-state.compact{padding:12px 18px}.search-result-more{display:block;width:100%;padding:12px 16px;border:0;border-top:1px solid var(--bd-eff1f3);background:var(--bg-fff);color:var(--fg-2563eb);font-size:13px;text-align:center}.chat-search-result{display:flex;width:100%;min-height:62px;flex-direction:column;gap:4px;padding:10px 16px;border:0;border-bottom:1px solid var(--bd-eff1f3);background:var(--bg-fff);color:var(--fg-0f1419);text-align:left}.chat-search-result:active{background:var(--bg-f7f9f9)}.search-result-meta{display:flex;align-items:center;justify-content:space-between;gap:12px}.search-result-meta strong{font-size:12px}.search-result-meta time{color:var(--fg-8b98a5);font-size:11px}.search-result-preview{display:-webkit-box;overflow:hidden;color:var(--fg-536471);font-size:13px;line-height:1.35;-webkit-box-orient:vertical;-webkit-line-clamp:2}.peer-profile,.message-avatar-link{padding:0;border:0;background:transparent;color:inherit;cursor:pointer}.avatar-profile-link,.message-avatar-link{display:grid;place-items:center}.name-profile-link{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left;font-size:16px;font-weight:700}.peer-profile:focus-visible,.message-avatar-link:focus-visible{outline:2px solid #2563eb;outline-offset:2px;border-radius:6px}.back-button{display:grid;width:38px;height:42px;padding:8px;place-items:center;border:0;border-radius:50%;background:transparent;color:var(--fg-0f1419)}.back-button:active{background:var(--bg-eff3f4)}.back-button svg{width:23px;height:23px;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}
.message-list{min-height:0;overflow-x:hidden;overflow-y:auto;padding:12px 12px 16px;overscroll-behavior:contain}.message-list.reversed{display:flex;flex-direction:column-reverse;overflow-anchor:none}.message-list.reversed>.message-list-content{flex:none}.relationship-notice,.empty-chat,.history-rescan-notice{margin:14px auto;padding:9px 13px;color:var(--fg-536471);font-size:12px;text-align:center}.message-time{display:block;margin:16px 0 10px;color:var(--fg-8b98a5);font-size:11px;text-align:center}.message-line{display:flex;align-items:flex-end;gap:6px;margin:3px 0;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}
.message-line .message-bubble,.message-line .message-bubble *{-webkit-user-select:none!important;user-select:none!important;-webkit-touch-callout:none!important}
.message-line .bubble-text,.message-line .quoted-message,.message-line .quoted-message *{-webkit-user-select:none!important;user-select:none!important;-webkit-touch-callout:none!important}.message-line.own{justify-content:flex-end}.avatar-slot{display:flex;width:28px;flex:0 0 28px}.swipe-reply-indicator{display:grid;height:30px;flex:0 0 auto;place-items:center;overflow:hidden;border-radius:50%;color:var(--fg-657786);transition:color 120ms ease,background 120ms ease}.swipe-reply-indicator.active{background:var(--bg-e8f4fd);color:var(--fg-1687e8)}.swipe-reply-indicator svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}.message-stack{display:flex;max-width:min(76%,430px);align-items:flex-end;flex-direction:column}.message-line:not(.own) .message-stack{align-items:flex-start}.message-bubble{max-width:100%;padding:9px 12px;border-radius:18px 18px 18px 5px;background:var(--bg-eff3f4);color:var(--fg-0f1419);line-height:1.45;overflow:hidden}.message-line.own .message-bubble{border-radius:18px 18px 5px 18px;background:var(--bg-d9efff)}.quoted-message{display:flex;width:100%;min-width:0;flex-direction:column;gap:1px;margin:0 0 6px;padding:6px 8px;border:0;border-left:3px solid #1687e8;border-radius:7px;background:var(--bg-rgba-255-255-255-58);color:inherit;font:inherit;line-height:1.25;text-align:left;cursor:pointer;-webkit-tap-highlight-color:transparent}.quoted-message:active{background:var(--bg-rgba-255-255-255-88)}.quoted-message strong{overflow:hidden;color:var(--fg-536471);font-size:11px;font-weight:700;text-overflow:ellipsis;white-space:nowrap}.quoted-message span{overflow:hidden;max-width:280px;color:var(--fg-536471);font-size:12px;text-overflow:ellipsis;white-space:nowrap}.message-line.message-highlight .message-bubble{animation:message-target-highlight 1.25s ease-out}.message-stack:has(.link-cards.video){flex:1 1 auto;max-width:min(100%,560px)}.message-bubble:has(.link-cards.video){width:100%}.message-bubble:has(.link-cards.video) .link-cards{margin-right:-12px;margin-left:-12px}.message-bubble:has(.link-cards.video) .link-cards :deep(.link-card){border-right:0;border-left:0;border-radius:0}.bubble-text{display:block;white-space:pre-wrap;overflow-wrap:anywhere;font-size:15px}.call-back-link{display:inline-block;margin-top:4px;padding:2px 0;border:0;background:transparent;color:var(--fg-1687e8);font:inherit;font-size:13px;font-weight:650;cursor:pointer}.optimistic-image{display:block;width:min(260px,65vw);max-height:320px;margin:6px -4px -1px;object-fit:cover;border-radius:12px}.message-bubble :deep(.post-image-preview){margin:-9px -12px}.message-bubble :deep(.carousel-shell){border-radius:16px}.media-caption-bubble{width:min(260px,65vw);padding:0}.media-caption-bubble>.quoted-message{margin:8px 10px 6px}.media-caption-bubble .optimistic-image{width:100%;max-height:320px;margin:0;border-radius:0}.media-caption-bubble :deep(.post-image-preview){margin:0}.media-caption-bubble :deep(.carousel-shell){margin:0;border-radius:0}.caption-area{padding:8px 10px 7px}
.audio-bubble{padding:9px 10px}
.file-bubble{padding:2px}
/* A fixed width before the image decrypts: its aspect-ratio placeholder then has
   its final height, so older history does not jump as images arrive. */
.image-bubble{box-sizing:border-box;width:min(260px,65vw)}
.selected-files{display:flex;flex-direction:column;gap:6px;margin:0 16px 8px}.selected-file{display:flex;align-items:center;gap:8px;min-height:40px;padding:0 6px 0 12px;border:1px solid var(--bd-e2e8f0);border-radius:10px;background:var(--bg-fff);color:var(--fg-0f1419);font-size:14px}.selected-file-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.selected-file small{flex:0 0 auto;color:var(--fg-64748b);font-size:12px}.selected-file button{display:grid;place-items:center;flex:0 0 32px;width:32px;height:32px;border:0;border-radius:50%;background:transparent;color:var(--fg-64748b);font-size:20px}
.message-line.action-menu-source .message-bubble{box-shadow:0 0 0 3px rgba(22,135,232,.12)}
@keyframes message-target-highlight{0%{filter:brightness(.92);box-shadow:0 0 0 4px rgba(22,135,232,.24)}55%{filter:brightness(.98);box-shadow:0 0 0 3px rgba(22,135,232,.12)}100%{filter:none;box-shadow:0 0 0 0 rgba(22,135,232,0)}}
.jump-to-latest{position:absolute;right:18px;bottom:calc(94px + env(safe-area-inset-bottom));z-index:4;display:flex;min-width:42px;height:42px;align-items:center;justify-content:center;gap:6px;padding:0 12px;border:1px solid var(--bd-d8dee5);border-radius:999px;background:var(--bg-fff);color:var(--fg-0f1419);box-shadow:0 5px 18px rgba(15,23,42,.16);font-size:14px;cursor:pointer;-webkit-tap-highlight-color:transparent}.jump-to-latest:active{background:var(--bg-f7f9f9);transform:scale(.97)}.jump-to-latest>span{font-size:20px;line-height:1}.jump-to-latest strong{font-size:12px;font-weight:650;white-space:nowrap}
.composer-region{position:relative;z-index:3;width:min(100%,720px);margin:0 auto;padding:4px 0 calc(28px + env(safe-area-inset-bottom));background:linear-gradient(180deg,var(--bg-rgba-255-255-255-0),var(--bg-fff) 22%);transition:padding-bottom 180ms ease}.composer-region:has(.chat-composer:focus-within){padding-bottom:calc(8px + env(safe-area-inset-bottom))}
.replying-preview{display:flex;min-width:0;align-items:center;gap:10px;margin:0 16px 6px;padding:7px 10px 7px 12px;border-left:3px solid #1687e8;border-radius:10px;background:var(--bg-f7f9f9)}.replying-copy{display:flex;min-width:0;flex:1;flex-direction:column;gap:1px}.replying-copy strong,.replying-copy span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.replying-copy strong{color:var(--fg-0f1419);font-size:12px}.replying-copy span{color:var(--fg-536471);font-size:12px}.replying-preview>button{width:30px;height:30px;flex:0 0 30px;padding:0;border:0;border-radius:50%;background:transparent;color:var(--fg-536471);font-size:22px}.replying-preview>button:active{background:var(--bg-e8ecef)}
.selected-images{display:flex;gap:9px;margin:0 16px 8px;padding:6px 8px;overflow-x:auto;overscroll-behavior-x:contain;scroll-snap-type:x proximity}.selected-image{position:relative;width:64px;height:64px;flex:0 0 64px;scroll-snap-align:start}.selected-image img,.selected-image video{display:block;width:100%;height:100%;object-fit:cover;background:#000;border:1px solid var(--bd-e2e8f0);border-radius:12px}.selected-image button{position:absolute;top:-6px;right:-6px;width:22px;height:22px;padding:0;border:0;border-radius:50%;background:#263241;color:#fff}.voice-error{margin:0 24px 6px;color:var(--fg-dc2626);font-size:12px}
.chat-composer{position:relative;width:calc(100% - 48px);min-width:0;margin:0 auto;border:1px solid var(--bd-d8dee5);border-radius:24px;background:var(--bg-fff);box-shadow:0 4px 18px rgba(15,23,42,.11);transition:width 180ms ease,border-color 180ms ease,box-shadow 180ms ease}.chat-composer:focus-within{width:calc(100% - 32px);border-color:var(--bd-c8d0d9);box-shadow:0 5px 20px rgba(15,23,42,.13)}.composer-normal{display:grid;box-sizing:border-box;min-width:0;min-height:48px;grid-template-columns:44px minmax(0,1fr) 44px;align-items:center;padding:2px 8px;transition:min-height 180ms ease}.composer-normal textarea{grid-column:2;grid-row:1;min-width:0;min-height:36px;max-height:108px;box-sizing:border-box;padding:7px 6px 6px;border:0;outline:0;resize:none;overflow-y:hidden;background:transparent;color:var(--fg-0f1419);font:inherit;font-size:16px;line-height:22px}.composer-actions{display:contents}.composer-actions-spacer{display:none}.composer-actions .attachment-button{grid-column:1;grid-row:1}.composer-actions .send-button{grid-column:3;grid-row:1}.persistent-microphone{grid-column:3;grid-row:1;align-self:center;justify-self:end;z-index:1}.composer-normal:focus-within{min-height:76px;grid-template-columns:minmax(0,1fr);grid-template-rows:auto 34px;align-items:stretch;padding:6px 8px 4px}.composer-normal:focus-within textarea{grid-column:1;grid-row:1;width:100%;padding:4px 6px 3px}.composer-normal:focus-within .composer-actions{display:flex;grid-column:1;grid-row:2;min-width:0;min-height:34px;align-items:center;justify-content:space-between}.composer-normal:focus-within .composer-actions-spacer{display:block;flex:1}.composer-normal:focus-within .persistent-microphone{grid-column:1;grid-row:2;justify-self:end;align-self:center}.composer-normal.voice-active{display:flex;min-height:48px;align-items:center;gap:4px;padding:2px 8px}.composer-normal.voice-active .persistent-microphone{margin-left:auto}.composer-preview{display:flex;box-sizing:border-box;min-width:0;min-height:48px;align-items:center;gap:4px;padding:2px 8px}.image-input{display:none}.attachment-file-input{position:absolute;inset:0;width:100%;height:100%;margin:0;padding:0;opacity:0;cursor:pointer}.attachment-button.disabled{opacity:.36;pointer-events:none}.composer-icon-button{display:grid;position:relative;width:44px;height:44px;flex:0 0 44px;margin:-5px;padding:5px;place-items:center;border:0;border-radius:50%;background:transparent;color:var(--fg-0f1419);-webkit-tap-highlight-color:transparent}.composer-icon-visual{display:grid;width:34px;height:34px;place-items:center;border-radius:50%;background:transparent}.composer-icon-visual svg{display:block;width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}.attachment-button .composer-icon-visual svg{width:20px;height:20px;stroke-width:1.8}.microphone-button{-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;touch-action:none}.microphone-button.active .composer-icon-visual{background:var(--bg-f1f5f9)}.send-button{color:#fff}.send-button .send-visual{background:var(--bg-0f1419)}.send-button .send-visual svg{width:18px;height:18px}.chat-composer button:disabled{opacity:.36}
.composer-recording{display:flex;min-width:0;flex:1;height:46px;align-items:center;gap:8px;padding:0 8px;touch-action:none}.recording-dot{width:9px;height:9px;flex:0 0 9px;border-radius:50%;background:#ef4444;animation:recording-pulse 1.2s ease-in-out infinite}.composer-recording.cancelling .recording-dot{animation:none}.composer-recording strong{font-size:14px;font-variant-numeric:tabular-nums}.voice-waveform{display:flex;height:22px;align-items:center;gap:2px}.voice-waveform i{display:block;width:2px;height:8px;border-radius:2px;background:#8b98a5;animation:voice-wave .72s ease-in-out infinite alternate}.voice-waveform i:nth-child(2){animation-delay:-.18s}.voice-waveform i:nth-child(3){animation-delay:-.36s}.voice-waveform i:nth-child(4){animation-delay:-.54s}.voice-waveform i:nth-child(5){animation-delay:-.27s}.voice-gesture-hint{margin-left:auto;color:var(--fg-657786);font-size:12px;white-space:nowrap}.composer-recording.cancelling .voice-gesture-hint{color:var(--fg-dc2626)}.voice-lock-label{margin-left:auto;color:var(--fg-657786);font-size:12px}.composer-recording button{min-width:50px;height:38px;border:0;background:transparent;color:var(--fg-536471);font-weight:600}.composer-recording .finish-recording{color:var(--fg-1687e8)}.finishing-label{margin-left:auto;color:var(--fg-536471);font-size:14px}.composer-preview{padding-left:10px}.composer-voice-preview{min-width:0;flex:1}.composer-preview :deep(.voice-message){min-width:0;grid-template-columns:34px minmax(70px,1fr) 36px}.remove-audio{font-size:25px;color:var(--fg-64748b)}
@keyframes recording-pulse{50%{opacity:.35}}@keyframes voice-wave{from{height:5px}to{height:19px}}
@media (min-width:768px){.composer-region{padding-bottom:16px}.message-list{width:min(100%,720px);margin:0 auto}}
@media (prefers-reduced-motion:reduce){.message-line.message-highlight .message-bubble{animation:none;box-shadow:0 0 0 3px rgba(22,135,232,.16)}}

/* PR2 disappearing-message UI: small opt-in control without changing composer geometry. */
.dm-attachment-menu{position:absolute;z-index:12;left:24px;bottom:calc(100% + 5px);display:grid;min-width:188px;overflow:hidden;border:1px solid var(--bd-e5eaf0);border-radius:17px;background:var(--bg-fff);box-shadow:0 10px 32px rgba(15,23,42,.17)}
.dm-attachment-menu button{display:flex;min-height:48px;align-items:center;gap:12px;padding:0 16px;border:0;border-bottom:1px solid var(--bd-f0f2f4);background:transparent;color:var(--fg-0f1419);text-align:left;font:inherit;font-size:14px}
.dm-attachment-menu button:last-child{border-bottom:0}.dm-attachment-menu button:active{background:var(--bg-f4f6f8)}.dm-attachment-menu button span{display:inline-grid;width:23px;place-items:center;font-size:21px;color:var(--fg-64748b)}
.temporary-composer-mode{display:flex;align-items:center;gap:8px;margin:0 24px 7px;padding:6px 9px 6px 12px;border:1px solid var(--bd-f4ddd9);border-radius:13px;background:var(--bg-fff8f7);color:var(--fg-94423c);font-size:12px}
.temporary-composer-mode>span{font-weight:650;flex:1;white-space:nowrap}.temporary-composer-mode label{color:var(--fg-8d5752)}.temporary-composer-mode select{max-width:100px;min-height:30px;padding:3px 6px;border:1px solid var(--bd-e9c8c3);border-radius:9px;background:var(--bg-fff);color:var(--fg-5d342f);font:inherit;font-size:13px}
.temporary-composer-mode button{width:28px;height:30px;flex-shrink:0;padding:0;border:0;background:transparent;color:var(--fg-8d5752);font-size:23px}
/* NIP-17 friend recommendation cards (the picker is RecommendationPicker.vue). */
.message-line .location-bubble{min-width:215px;max-width:min(80vw,320px);padding:0;border:1px solid var(--bd-e1e7ed);background:var(--bg-fff);color:var(--fg-0f1419);overflow:hidden}
.message-line .recommendation-bubble{min-width:215px;max-width:min(80vw,320px);padding:0;border:1px solid var(--bd-e1e7ed);background:var(--bg-fff);color:var(--fg-0f1419);overflow:hidden}
.recommended-friend-card{display:flex;flex-direction:column;gap:10px;min-width:215px;padding:14px;box-sizing:border-box}
.recommendation-eyebrow{font-size:11px;font-weight:700;color:var(--fg-536471)}
.recommendation-bio{margin:0;color:var(--fg-536471);font-size:12px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:5;overflow:hidden}
.recommendation-identity{display:flex;align-items:center;gap:10px;min-width:0}
.recommendation-identity-text{display:flex;min-width:0;flex-direction:column;gap:4px}
.recommendation-identity-text strong{font-size:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.recommendation-identity-text small{color:var(--fg-657786);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.recommendation-action{min-height:38px;padding:8px;border:0;border-radius:10px;background:#1687e8;color:#fff;font-size:13px;font-weight:650}
.recommendation-action:disabled{background:var(--bg-eef2f6);color:var(--fg-8493a2)}
.recommendation-hint{color:var(--fg-8b98a5);font-size:10px;line-height:1.45}
.sr-file-input{position:absolute!important;width:1px!important;height:1px!important;left:-9999px!important;overflow:hidden!important;opacity:0!important;pointer-events:none!important}
.message-line .disappearing-bubble{min-width:154px;max-width:min(76vw,290px);border:1px solid var(--bd-eae2e0);background:var(--bg-fcf9f8);color:var(--fg-3b3030)}
.message-line.own .disappearing-bubble{border-color:var(--bd-e9d0cd);background:var(--bg-fbebea)}
.temporary-message{display:flex;min-width:0;flex-direction:column;gap:5px}
.temporary-heading{font-size:13px;font-weight:650;color:var(--fg-995950)}.temporary-caption{font-size:11px;color:var(--fg-996b65)}.temporary-fallback{line-height:1.45}
.temporary-countdown{display:block;padding-top:5px;border-top:1px solid var(--bd-e8dcd9);color:var(--fg-a55249);font-size:11px;font-variant-numeric:tabular-nums}
.temporary-reveal{display:flex;width:100%;min-width:150px;flex-direction:column;gap:4px;padding:2px 0;border:0;background:transparent;color:var(--fg-6c403d);text-align:left;cursor:pointer}
.temporary-reveal strong{font-size:13px;font-weight:650}.temporary-reveal>span{font-size:14px;color:var(--fg-bd584f)}.temporary-reveal small{font-size:11px;color:var(--fg-927370)}.temporary-reveal:disabled{opacity:.5}
.burned-placeholder{display:flex;align-items:center;gap:6px;color:var(--fg-8c8280);font-size:12px;white-space:nowrap}
@media (max-width:360px){.temporary-composer-mode{margin-right:16px;margin-left:16px}.temporary-composer-mode select{max-width:85px}}

/*
 * Mobile quoted replies: constrain the entire sizing chain, not just the
 * preview text. WebKit otherwise allows a long quoted URL / unbroken string
 * to contribute to flex/grid min-content widths and widen the PWA.
 */
.message-stack,
.message-bubble {
  min-width: 0;
}
.message-bubble {
  box-sizing: border-box;
  overflow-wrap: anywhere;
}
.quoted-message {
  box-sizing: border-box;
  max-width: 100%;
  overflow: hidden;
}
.quoted-message strong,
.quoted-message span {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.quoted-message span {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  white-space: normal;
}
/* 100% width plus 10px margins on each side previously overflowed media captions. */
.media-caption-bubble > .quoted-message {
  width: calc(100% - 20px);
}
.composer-region {
  box-sizing: border-box;
  min-width: 0;
  max-width: 100%;
}
.replying-preview {
  box-sizing: border-box;
  max-width: calc(100% - 32px);
  overflow: hidden;
}
.replying-copy strong,
.replying-copy span {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}
.replying-copy span {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  white-space: normal;
}

.selected-video-badge{position:absolute;left:5px;bottom:5px;display:grid;width:20px;height:20px;place-items:center;border-radius:50%;background:rgba(15,20,25,.72);color:#fff;font-size:9px;pointer-events:none}.dm-video{width:min(260px,65vw);margin:-9px -12px}.quoted-message+.dm-video{margin-top:0}.dm-video :deep(.video-player-container),.dm-video-preview{display:block;width:100%;max-height:360px;border-radius:16px;background:#000}
</style>
