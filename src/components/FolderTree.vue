<script setup>
// One level of the sidebar folder tree; renders its children recursively.
import Icon from './Icon.vue';

defineProps({
  nodes: { type: Array, required: true }, // [{ name, path, count, children }]
  selected: { type: String, default: null },
  expanded: { type: Set, required: true },
  depth: { type: Number, default: 0 },
  editable: Boolean, // logged in: hovering a row shows "new subfolder / rename / delete"
});
const emit = defineEmits(['select', 'toggle', 'create', 'rename', 'delete']);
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
        <span v-if="editable" class="tree-actions" @click.stop>
          <button title="Tạo thư mục con" @click="emit('create', n.path)"><Icon name="plus" :size="14" /></button>
          <button title="Đổi tên thư mục" @click="emit('rename', n.path)"><Icon name="edit" :size="14" /></button>
          <button title="Xóa thư mục (chỉ khi rỗng)" @click="emit('delete', n.path)"><Icon name="trash" :size="14" /></button>
        </span>
        <b>{{ n.count }}</b>
      </div>
      <FolderTree
        v-if="n.children.length && expanded.has(n.path)"
        :nodes="n.children"
        :selected="selected"
        :expanded="expanded"
        :depth="depth + 1"
        :editable="editable"
        @select="(p) => emit('select', p)"
        @toggle="(p) => emit('toggle', p)"
        @create="(p) => emit('create', p)"
        @rename="(p) => emit('rename', p)"
        @delete="(p) => emit('delete', p)"
      />
    </li>
  </ul>
</template>
