<script setup>
// One level of the sidebar folder tree; renders its children recursively.
import Icon from './Icon.vue';

defineProps({
  nodes: { type: Array, required: true }, // [{ name, path, count, children }]
  selected: { type: String, default: null },
  expanded: { type: Set, required: true },
  depth: { type: Number, default: 0 },
});
const emit = defineEmits(['select', 'toggle']);
</script>

<template>
  <ul class="tree" role="group">
    <li v-for="n in nodes" :key="n.path">
      <div
        :class="['tree-row', { on: selected === n.path }]"
        :style="{ paddingLeft: 6 + depth * 14 + 'px' }"
        role="treeitem"
        :aria-expanded="n.children.length ? expanded.has(n.path) : undefined"
        :title="n.path"
        @click="emit('select', n.path)"
      >
        <button
          v-if="n.children.length"
          :class="['tree-caret', { open: expanded.has(n.path) }]"
          :title="expanded.has(n.path) ? 'Thu gọn' : 'Mở rộng'"
          @click.stop="emit('toggle', n.path)"
        ><Icon name="next" :size="14" /></button>
        <span v-else class="tree-caret"></span>
        <Icon name="folder" :size="16" />
        <span class="tree-name">{{ n.name }}</span>
        <b>{{ n.count }}</b>
      </div>
      <FolderTree
        v-if="n.children.length && expanded.has(n.path)"
        :nodes="n.children"
        :selected="selected"
        :expanded="expanded"
        :depth="depth + 1"
        @select="(p) => emit('select', p)"
        @toggle="(p) => emit('toggle', p)"
      />
    </li>
  </ul>
</template>
