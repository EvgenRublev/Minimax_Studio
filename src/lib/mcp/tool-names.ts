/**
 * Имена инструментов MCP (правка 1410; studio_refine — 1420; studio_extend_video — 1421;
 * правка 1430 — монтаж, доска, кинотека, обучение). Один список для сервера, настроек и тестов.
 */
export const STUDIO_MCP_TOOL_NAMES = [
  'studio_status',
  'studio_get_options',
  'studio_list_gallery',
  'studio_get_gallery_item',
  'studio_list_assets',
  'studio_generate_video',
  'studio_generate_image',
  'studio_refine',
  'studio_extend_video',
  'studio_create_asset',
  'studio_get_job',
  'studio_cancel_job',
  // Монтаж (правка 1430)
  'studio_get_montage',
  'studio_add_montage_shot',
  'studio_update_montage_shot',
  'studio_add_montage_layer',
  'studio_update_montage_layer',
  'studio_add_montage_audio',
  'studio_update_montage_audio',
  'studio_remove_montage_clip',
  'studio_set_montage_sequence',
  'studio_render_montage',
  // Доска (правка 1430)
  'studio_get_board',
  'studio_add_board_item',
  'studio_update_board_item',
  'studio_remove_board_items',
  'studio_duplicate_board_items',
  'studio_move_board_items',
  'studio_order_board_items',
  'studio_select_board_items',
  'studio_set_board_view',
  'studio_set_board_settings',
  'studio_clear_board',
  // Кинотека и обучение (правка 1430)
  'studio_list_films',
  'studio_get_film',
  'studio_get_learn',
  'studio_read_learn',
] as const